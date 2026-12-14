// Usage rows, one for every connected account, however many, Claude and OpenAI
// (Codex) alike. Pure: no DOM, no Electron. (The sidebar's AI Capacity line and
// its window are shared/capacityView.ts; nothing folds or unfolds there any more.)
//
// An account with no usable reading is never left out: its row says
// "Usage not available: <reason>" in plain words.

import type { AccountInfo, AccountUsage, UsageLimit } from './types'
import type { AccountProvider, ProviderAccountInfo } from './providers'
import { codexUsageNote } from './providers'
import { isClaudeKeyAccount } from './claudeKeys'
import { codexCreditsText, codexUsageNeedsRefresh, codexWindowDisplayLabel } from './codexUsage'
import { accountShortLabel } from './workerAccount'
import { unavailableText } from './usageEstimate'
import { aiAccounts } from './aiAccounts'
import { effectiveLimits } from './effectiveUsage'
import { usageRows } from './usageRows'
import { signInAlerts, signInCheckingText, type SignInAlert } from './signInAlert'

export interface UsagePanelRow {
  id: string
  provider: AccountProvider
  /** The badge, e.g. "S1C" or "S3O". */
  short: string
  label: string
  /** Hover text for the name: email / plan. */
  title: string
  /** Session and Week bars, with each model's own 5-hour and week bars between them (shared/usageRows.ts;
   *  empty when unavailable). resetsAt is '' when the provider gave none. */
  limits: UsageLimit[]
  /** "Usage not available: <reason>" when there are no bars, or a sign-in problem to show beside them. */
  unavailable?: string
  /** Claude only: the usage entry the forecast and notes come from. */
  usage?: AccountUsage
  credits?: string // Codex subscription credits, never a currency
  stale?: boolean
  /** Its sign-in is gone (shared/signInAlert.ts): the warning goes first and `limits` are only the last known figures. */
  signIn?: SignInAlert
  /** Its sign-in is being checked or renewed: a quiet line, nothing fired. */
  checking?: string
  /** A Claude API-key account: pay per use, no plan bars, and left out of the bundle's combined weekly line. */
  paidKey?: boolean
}

/** A Claude API-key account's usage line in place of bars. */
export const PAID_KEY_USAGE = 'Pay per use (API key): no plan limits'

const notAvailable = (reason: string): string => `Usage not available: ${reason.replace(/[.\s]+$/, '').replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase())}`

/** Match the supplied duration, never the position or shortest surviving window. */
export function codexLimits(a: Pick<ProviderAccountInfo, 'usage'>): UsageLimit[] {
  const windows = a.usage?.windows ?? []
  return windows.map((w) => ({
    label: codexWindowDisplayLabel(w),
    percent: w.percent,
    resetsAt: w.resetsAt ?? ''
  }))
}

function claudeRow(account: AccountInfo, usage: AccountUsage | undefined, loaded: boolean): UsagePanelRow {
  // A Claude API-key account has no plan limits: no bars, one plain line instead (shared/claudeKeys.ts).
  if (isClaudeKeyAccount(account) || usage?.paidKey) {
    return { id: account.id, provider: 'claude', short: accountShortLabel(account.label), label: account.label, title: `API key${account.keyHint ? ` ending ${account.keyHint}` : ''} · pay per use`, limits: [], unavailable: account.status === 'signed-out' ? `${PAID_KEY_USAGE} · key not accepted` : PAID_KEY_USAGE, paidKey: true, ...(usage ? { usage } : {}) }
  }
  // Effective values (shared/effectiveUsage.ts): a used-up week makes the Session read 100% until the weekly reset.
  // A model's own limits (Fable's 5-hour window, Opus's week) are rows of their own (shared/usageRows.ts).
  const limits: UsageLimit[] = effectiveLimits(usageRows(usage?.limits))
  let unavailable: string | undefined
  const lost = signInAlerts([account])[0]
  if (lost) unavailable = undefined // the sign-in warning says it, above the last known figures
  else if (usage?.problem === 'signin') unavailable = unavailableText(usage, usage.label, false)
  else if (!limits.length) {
    if (account.status === 'signed-out') unavailable = notAvailable('not signed in')
    else if (usage) unavailable = notAvailable(usage.error || 'no reading yet')
    else unavailable = notAvailable(loaded ? 'no reading yet' : 'reading it now')
  }
  return {
    id: account.id,
    provider: 'claude',
    short: accountShortLabel(account.label),
    label: account.label,
    title: [account.email, account.plan].filter(Boolean).join(' · '),
    limits,
    ...(unavailable ? { unavailable } : {}),
    ...(usage ? { usage } : {}),
    ...(lost ? { signIn: lost } : account.signIn ? { checking: signInCheckingText(account.signIn) } : {})
  }
}

function openaiRow(a: ProviderAccountInfo): UsagePanelRow {
  const limits = codexLimits(a)
  const lost = signInAlerts([], [a])[0]
  const reason = lost ? null : (codexUsageNote(a) ?? (limits.length ? null : 'no reading yet'))
  return {
    id: a.id,
    provider: a.provider,
    short: accountShortLabel(a.label),
    label: a.label,
    title: ['Codex', a.usage?.plan ?? a.plan].filter(Boolean).join(' · '),
    limits,
    credits: codexCreditsText(a.usage),
    stale: codexUsageNeedsRefresh(a.usage, Date.now()),
    ...(reason ? { unavailable: notAvailable(reason) } : {}),
    ...(lost ? { signIn: lost } : {})
  }
}

/** Every account, in order: the Claude accounts, then the OpenAI ones. Nothing is dropped, however many there are. */
export function buildUsageRows(
  claude: readonly AccountInfo[],
  usage: readonly AccountUsage[] | null | undefined,
  openai: readonly ProviderAccountInfo[]
): UsagePanelRow[] {
  return aiAccounts(claude, openai).map((a) => a.provider === 'claude'
    ? claudeRow(a.account, usage?.find((u) => u.accountId === a.id), !!usage)
    : openaiRow(a.account))
}

// ---- One provider's accounts combined (the sidebar's "All 3 accounts · Week" line) ----
// For a provider with 2 or more accounts: the weekly window each account reports (Claude's
// "Week", Codex's 7-day window, both labelled "Week" in the rows), added up. used = the sum of
// the reported percents, capacity = 100 × the accounts that report one, so 3 accounts at
// 20/50/90 are 160 of 300 (53%, 1.4 accounts' worth left). An account that reports no weekly
// figure is never guessed: it is listed in `unavailable` and left out of both sums. With no
// account reporting, `reporting` is 0 and the line says "Unavailable".

export interface ProviderUsageTotal {
  provider: AccountProvider
  accounts: number
  /** Accounts that report a weekly figure. */
  reporting: number
  /** Sum of the reported weekly percents. */
  used: number
  /** 100 × reporting. */
  capacity: number
  /** used / reporting (0–100), or null when nothing reports. */
  percent: number | null
  /** Accounts' worth of weekly allowance left: (capacity − used) / 100. */
  left: number
  /** Some figure is the meter's own estimate since the last reading ("~"). */
  estimated: boolean
  /** The soonest weekly reset among the reporting accounts (ISO), or ''. */
  earliestReset: string
  /** Labels of the accounts without a weekly figure. */
  unavailable: string[]
}

/** The account-wide weekly limit a row reports, or undefined. */
export function weeklyLimit(row: Pick<UsagePanelRow, 'limits'>): UsageLimit | undefined {
  return row.limits.find((l) => l.label === 'Week' && !l.model && Number.isFinite(l.percent))
}

/** The combined line's heading: "All 3 accounts · Week" only when every account reports, else "2 of 3 accounts · Week". */
export function totalHeading(t: Pick<ProviderUsageTotal, 'accounts' | 'reporting'>): string {
  return t.reporting >= t.accounts ? `All ${t.accounts} accounts · Week` : `${t.reporting} of ${t.accounts} accounts · Week`
}

/** One reading for every provider and row: how much is USED ("31% used", "~31% used" when estimated). */
export function usedText(percent: number, estimated?: boolean): string {
  if (!Number.isFinite(percent)) return 'Unknown'
  return `${estimated ? '~' : ''}${Math.round(Math.max(0, Math.min(100, percent)))}% used`
}

export function providerTotals(rows: readonly UsagePanelRow[]): ProviderUsageTotal[] {
  const out: ProviderUsageTotal[] = []
  const providers = [...new Set(rows.map((r) => r.provider))]
  for (const provider of providers) {
    // A paid API-key account has no weekly allowance: it is not part of the combined line.
    const mine = rows.filter((r) => r.provider === provider && !r.paidKey)
    if (mine.length < 2) continue
    // An account whose sign-in is gone has only last known figures: never counted as current.
    const weeks = mine.map((r) => ({ row: r, week: r.signIn ? undefined : weeklyLimit(r) }))
    const reported = weeks.filter((w) => w.week)
    const used = reported.reduce((sum, w) => sum + Math.min(100, Math.max(0, w.week!.percent)), 0)
    const capacity = 100 * reported.length
    const resets = reported.map((w) => w.week!.resetsAt).filter((t) => t && Number.isFinite(Date.parse(t))).sort((a, b) => Date.parse(a) - Date.parse(b))
    out.push({
      provider,
      accounts: mine.length,
      reporting: reported.length,
      used,
      capacity,
      percent: reported.length ? used / reported.length : null,
      left: (capacity - used) / 100,
      estimated: reported.some((w) => !!w.week!.estimated),
      earliestReset: resets[0] ?? '',
      unavailable: weeks.filter((w) => !w.week).map((w) => w.row.label)
    })
  }
  return out
}
