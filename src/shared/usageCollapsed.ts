// The usage panel folded to one line: "Usage 32% / 18%" (UsageMeter.tsx).
// One percentage per Claude account, in account order: the share of the 5-hour
// session limit already used, the same number the open panel shows as Session.
// Pure: no DOM, no Electron.

import { codexPercentText } from './codexUsage'

export interface CollapsedAccount {
  /** The account's short badge, e.g. "S1C" (for the tooltip). */
  short: string
  /** The Session limit's percent used, or null when it is not known (signed out, unavailable). */
  percent: number | null
  /** The percent includes an estimate since the last reading (shared/usageEstimate.ts): shown "~32%", as the open panel does. */
  estimated?: boolean
  codex?: boolean
  /** Its sign-in is gone (shared/signInAlert.ts): "!" in red, never its last known percent. */
  lost?: boolean
}

export interface CollapsedPart {
  /** "32%", "~32%" for an estimate, "–" when unknown, or "!" when its sign-in is gone. */
  text: string
  /** "S1C session 32% used". */
  title: string
  /** The bar colour class the open panel uses for this percent ('signin-lost': sign back in). */
  level: '' | 'high' | 'full' | 'signin-lost'
}

export function percentLevel(percent: number): '' | 'high' | 'full' {
  return percent >= 95 ? 'full' : percent >= 80 ? 'high' : ''
}

export function collapsedParts(accounts: CollapsedAccount[]): CollapsedPart[] {
  const named = accounts.length > 1
  return accounts.map((a) => {
    const who = named && a.short ? `${a.short} session` : 'Session'
    if (a.lost) return { text: '!', title: `${named && a.short ? a.short : 'This account'}: sign-in expired. Sign back in`, level: 'signin-lost' }
    if (a.percent === null || !Number.isFinite(a.percent)) return { text: '–', title: `${who}: not available`, level: '' }
    const rounded = Math.round(a.percent)
    if (a.codex) return { text: codexPercentText(a.percent), title: `${who} ${codexPercentText(a.percent)}`, level: percentLevel(a.percent) }
    if (a.estimated) return { text: `~${rounded}%`, title: `${who} about ${rounded}% used (estimated since the last check)`, level: percentLevel(a.percent) }
    return { text: `${rounded}%`, title: `${who} ${rounded}% used`, level: percentLevel(a.percent) }
  })
}

/** The whole folded line as plain text: "Usage 32% / 18%". */
export function collapsedLine(accounts: CollapsedAccount[]): string {
  return ['Usage', collapsedParts(accounts).map((p) => p.text).join(' / ')].filter(Boolean).join(' ')
}

/** The Session percent in a list of limits, or null. When Anthropic reported no 5-hour window (the Session
 * row is marked uncapped by main/usage.ts), the account-wide Week percent instead: the week is then the limit. */
export function sessionPercent(limits: Array<{ label: string; percent: number; uncapped?: boolean; model?: string }> | undefined | null): number | null {
  // The account's own session, never a model's 5-hour window (shared/usageRows.ts).
  const session = limits?.find((l) => l.label === 'Session' && !l.model)
  if (!session) return null
  if (!session.uncapped) return session.percent
  const week = limits?.find((l) => l.label === 'Week' && !l.model)
  return week ? week.percent : null
}
