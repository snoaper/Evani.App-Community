// Optional daily credit limits, one per kind of paid credit (the owner's rule, 3 Dec 2026: see TOOL-44; TOOL-24,
// ASK-27). Each kind has an on/off switch and a typed figure, saved in
// Settings.dailyCreditLimits. Off (the default, and what the old always-on OpenAI ceiling becomes): nothing waits,
// is refused or warned about for a daily limit. On: new work on that kind of credit is refused at the figure with a
// plain notice (no card). Claude plan limits are not credits and are not here. Pure: no Electron.

export type CreditKind = 'openai' | 'evani'
export interface DailyCreditLimit { on: boolean; limit: number }
export type DailyCreditLimits = Record<CreditKind, DailyCreditLimit>

export const DAILY_CREDIT_KINDS: readonly { kind: CreditKind; label: string; note: string }[] = Object.freeze([
  { kind: 'openai', label: 'OpenAI credits', note: 'Credits on your ChatGPT sign-in, used once its plan allowance is used up. Counted from the balance, so use outside Evani.App (your own Codex app) counts too.' },
  { kind: 'evani', label: 'Evani credits', note: 'Evani Cloud credits, for paid Evani models, pictures, video and sound.' }
])

// The figure a switch starts with when the owner first turns it on (a whole number of credits).
export const DAILY_LIMIT_FIGURES: Readonly<Record<CreditKind, number>> = Object.freeze({ openai: 1000, evani: 20 })
export const DAILY_LIMIT_MAX = 1_000_000

const whole = (raw: unknown, fallback: number): number => {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.replace(/[\s,]/g, '')) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.min(DAILY_LIMIT_MAX, Math.round(n)) : fallback
}

// The saved limits, cleaned: a switch is on only when saved as true; a figure is a whole number from 0 up.
export function dailyCreditLimitsOf(raw: unknown): DailyCreditLimits {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<CreditKind, unknown>>
  const one = (kind: CreditKind): DailyCreditLimit => {
    const v = (r[kind] && typeof r[kind] === 'object' ? r[kind] : {}) as { on?: unknown; limit?: unknown }
    return { on: v.on === true, limit: whole(v.limit, DAILY_LIMIT_FIGURES[kind]) }
  }
  return { openai: one('openai'), evani: one('evani') }
}

// Start-up migration of the saved settings (store.ts): the old OpenAI daily ceiling, always on with a default of
// 1,000 (openAiCreditGuard.dailyCeiling), becomes the OpenAI switch, OFF, keeping his figure for when he turns it on.
// The old field is dropped so it never comes back; anything else in the settings is untouched. Idempotent.
export function migrateDailyCreditLimits(settings: { openAiCreditGuard?: unknown; dailyCreditLimits?: unknown }): boolean {
  const old = settings.openAiCreditGuard && typeof settings.openAiCreditGuard === 'object' ? settings.openAiCreditGuard as Record<string, unknown> : undefined
  const hasOld = !!old && 'dailyCeiling' in old
  if (!hasOld && settings.dailyCreditLimits !== undefined) return false
  const limits = dailyCreditLimitsOf(settings.dailyCreditLimits)
  if (hasOld && settings.dailyCreditLimits === undefined) limits.openai = { on: false, limit: whole(old!.dailyCeiling, DAILY_LIMIT_FIGURES.openai) || DAILY_LIMIT_FIGURES.openai }
  settings.dailyCreditLimits = limits
  if (hasOld) { const { dailyCeiling: _gone, ...rest } = old!; settings.openAiCreditGuard = rest }
  return true
}

// One kind of credit spent today, from its balance readings.
export interface CreditSpendDay {
  day: string // local date, YYYY-MM-DD
  spent: number // credits the balance really fell by today
  outside?: number // of that, what fell while Evani.App ran no work on these credits (the owner's own Codex app ...)
  balance?: number // the last balance seen
  low?: number // the lowest balance since today's first reading or the last top-up: only a fall below it counts
  at?: number // when that balance was read (ms)
}

const pad = (n: number) => String(n).padStart(2, '0')
export function localDay(now: number): string {
  const d = new Date(now)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// A balance that bounces back by up to this much is jitter (a held amount released, a rounding), never a top-up.
export const CREDIT_JITTER = 50
const r2 = (n: number) => Math.round(n * 100) / 100

// A new balance reading. Each day starts from its own first reading (what was spent overnight, before it, is not
// today's). Only a real fall counts: below the lowest balance seen since then, so a balance that wobbles down and
// up is counted once; a rise of more than CREDIT_JITTER is a top-up and the count goes on from there. `ours`: Evani.App
// had work on these credits since the last reading; a fall without it also counts as outside. An older or
// same-time reading, or an unchanged balance, gives back the same record so the caller can skip a save.
export function noteCreditBalance(prev: CreditSpendDay | undefined, balance: number, at: number, now: number, ours = true): CreditSpendDay {
  const day = localDay(now)
  if (!Number.isFinite(balance)) return prev ?? { day, spent: 0 }
  if (prev?.at !== undefined && at <= prev.at) return prev
  if (!prev || prev.day !== day || prev.balance === undefined || !Number.isFinite(prev.balance)) return { day, spent: prev?.day === day ? prev.spent : 0, ...(prev?.day === day && prev.outside ? { outside: prev.outside } : {}), balance, low: balance, at }
  if (prev.balance === balance) return prev
  const low = typeof prev.low === 'number' && Number.isFinite(prev.low) ? prev.low : prev.balance
  let spent = prev.spent, outside = prev.outside ?? 0, nextLow = low
  if (balance < low) {
    const drop = low - balance
    spent += drop
    if (!ours) outside += drop
    nextLow = balance
  } else if (balance > low + CREDIT_JITTER) nextLow = balance
  return { day, spent: r2(spent), ...(outside > 0 ? { outside: r2(outside) } : {}), balance, low: nextLow, at }
}

export const creditsSpentToday = (rec: CreditSpendDay | undefined, now: number): number => (rec && rec.day === localDay(now) ? rec.spent : 0)
export const creditsOutsideToday = (rec: CreditSpendDay | undefined, now: number): number => (rec && rec.day === localDay(now) ? rec.outside ?? 0 : 0)

export const creditNumber = (n: number): string => n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })

const WAITS: Record<CreditKind, string> = {
  openai: 'New reviews, pictures and other OpenAI work on credits wait until tomorrow',
  evani: 'New Evani Cloud work (paid models, pictures, video and sound) waits until tomorrow'
}

// Why a daily limit stops new work on this kind of credit now, in plain words; undefined: it doesn't (always, when off).
export function dailyLimitStop(kind: CreditKind, limit: DailyCreditLimit, spentToday: number, outsideToday = 0): string | undefined {
  if (!limit.on) return undefined
  const label = DAILY_CREDIT_KINDS.find((k) => k.kind === kind)!.label
  if (limit.limit <= 0) return `Your daily limit for ${label} is 0, so none are used. Raise it or switch it off in Settings › Usage & limits.`
  if (!(spentToday >= limit.limit)) return undefined
  const outside = outsideToday > 0 ? ` ${creditNumber(Math.min(outsideToday, spentToday))} of that was used outside Evani.App (for example your own Codex app), which Evani.App can't pause.` : ''
  return `Today's limit for ${label} is reached: ${creditNumber(spentToday)} of ${creditNumber(limit.limit)} used.${outside} ${WAITS[kind]}, or raise or switch off the limit in Settings › Usage & limits. Work already running carries on.`
}

// One line for the cards while a daily limit is on: the limit and today's use. Off: no line (today's use shows only
// while a limit is on; the owner, 3 Dec 2026).
export function dailyLimitLine(limit: DailyCreditLimit | undefined, spentToday: number): string | undefined {
  return limit?.on ? `Daily limit ${creditNumber(limit.limit)} · ${creditNumber(spentToday)} used today` : undefined
}
