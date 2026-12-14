// A free usage reset on a Claude account ("Full reset" or "5-hour reset" on
// claude.ai's usage page): can Evani.App see one, how it says so, and what the
// "Use reset…" button and the out-of-usage card do.
//
// Seeing it: Claude Code reads reset offers from a `cedar_ember` block in the
// plan usage answer (api.anthropic.com/api/oauth/usage, the endpoint usage.ts
// reads). The block is only filled in for Claude Code's own status read
// (`?cedar_ember=1&skip_spend=1`, sent as Claude Code: see usage.ts). Each
// offer is a "grant" with how many resets are left, when it ends and which
// limits it clears. A grant that clears the weekly limit is a full reset; one
// that only clears the 5-hour session limit is a 5-hour reset. The fields are
// read exactly as Claude Code reads them (bundled CLI, read only).
//
// Using it: Evani.App never uses (claims) a reset. Nothing here or anywhere in
// the app calls the claim endpoint. The button and the card only open the usage
// page on claude.ai, in an Evani.App window signed in as the account that has
// the reset (usageResetWindow.ts), where you can use it yourself.

export const RESET_PAGE_URL = 'https://claude.ai/settings/usage'

export type ResetKind = 'full' | 'session' // full: clears the week too; session: the 5-hour limit only

export interface ResetOffer {
  kind: ResetKind
  resetsLeft: number
  useBy: string | null // ISO time the offer ends, when known
  usableNow: boolean
  label: string // the server's name for it, e.g. "Full reset" ('' when none)
}

export type ResetStatus =
  | {
      state: 'available'
      // The offer to show first (full before 5-hour, then the one ending soonest).
      resetsLeft: number
      useBy: string | null
      usableNow: boolean
      label: string
      kind?: ResetKind
      offers?: ResetOffer[] // every live offer, in that order
    }
  | { state: 'none' } // the account was checked and has no reset to use

// ---- Reading the server's answer, the way Claude Code reads it ----

// Limit names Claude Code knows; anything else in `clears` is dropped (as it does).
const LIMIT_TYPES = ['five_hour', 'seven_day', 'seven_day_overage_included', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_cowork', 'seven_day_omelette', 'seven_day_oauth_apps']
const GRANT_ID = /^[a-z0-9_-]{1,40}$/
// Why the server says no. "surface", "cli_version", "mobile" and the like are
// about who asked, not the account: they leave the status unknown. These are
// about the account: it has nothing to use.
const ACCOUNT_REASONS = ['no_grant', 'tier', 'seat', 'tenure']

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isDate = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))

interface Grant {
  id: string
  label: string
  resetsLeft: number
  endsAt: string | null
  clears: string[]
  paused: boolean
  usableNow: boolean
}

// One grant, or null when Claude Code would skip it (bad id, no count).
function readGrant(g: unknown): Grant | null {
  if (!isObject(g) || typeof g.id !== 'string' || !GRANT_ID.test(g.id) || !isCount(g.resets_left)) return null
  return {
    id: g.id,
    label: typeof g.label === 'string' ? g.label : '',
    resetsLeft: g.resets_left,
    endsAt: typeof g.ends_at === 'string' ? g.ends_at : null,
    clears: Array.isArray(g.clears) ? g.clears.filter((c): c is string => typeof c === 'string' && LIMIT_TYPES.includes(c)) : [],
    paused: g.paused === true,
    usableNow: g.usable_now === true
  }
}

function kindOf(g: Grant): ResetKind {
  if (g.clears.some((c) => c.startsWith('seven_day'))) return 'full'
  if (g.clears.includes('five_hour')) return 'session'
  return /5-hour|five.hour|session/i.test(g.label) ? 'session' : 'full'
}

// Claude Code's "has a reset to use" test: some left, not paused, not ended.
const live = (g: Grant, now: number) => g.resetsLeft > 0 && !g.paused && (g.endsAt === null || !isDate(g.endsAt) || Date.parse(g.endsAt) > now)

// The reset status in a plan usage answer. Null (unknown, "check on
// claude.ai") when the answer has no reset block, it doesn't look as expected,
// or the server wouldn't say for this kind of caller.
//
// Unlike Claude Code, a grant the answer lists is shown even when `eligible`
// is false: that flag says whether Claude Code may offer it in the terminal,
// and the reset is used on claude.ai, not here.
export function parseResetStatus(body: unknown, now: number = Date.now()): ResetStatus | null {
  if (!isObject(body)) return null
  const block = body.cedar_ember
  if (!isObject(block) || typeof block.eligible !== 'boolean') return null
  const grants = (Array.isArray(block.grants) ? block.grants : []).map(readGrant).filter((g): g is Grant => g !== null)
  const next = typeof block.next_grant_id === 'string' ? block.next_grant_id : null
  const offers = grants
    .filter((g) => live(g, now))
    .map((g) => ({ g, kind: kindOf(g) }))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'full' ? -1 : 1
      if ((a.g.id === next) !== (b.g.id === next)) return a.g.id === next ? -1 : 1
      const end = (x: Grant) => (x.endsAt && isDate(x.endsAt) ? Date.parse(x.endsAt) : Infinity)
      return end(a.g) - end(b.g)
    })
    .map(({ g, kind }): ResetOffer => ({ kind, resetsLeft: g.resetsLeft, useBy: g.endsAt && isDate(g.endsAt) ? g.endsAt : null, usableNow: g.usableNow, label: g.label }))
  if (offers.length) {
    const first = offers[0]
    return { state: 'available', resetsLeft: first.resetsLeft, useBy: first.useBy, usableNow: first.usableNow, label: first.label, kind: first.kind, offers }
  }
  if (block.eligible) return { state: 'none' }
  const reason = typeof block.ineligible_reason === 'string' ? block.ineligible_reason : ''
  return ACCOUNT_REASONS.includes(reason) ? { state: 'none' } : null
}

// The live offers in a status (old-style statuses without `offers` count as one full reset).
export function offersOf(status: ResetStatus | null | undefined): ResetOffer[] {
  if (status?.state !== 'available') return []
  if (status.offers?.length) return status.offers
  return [{ kind: status.kind ?? 'full', resetsLeft: status.resetsLeft, useBy: status.useBy, usableNow: status.usableNow, label: status.label }]
}

// How many resets an account has left in total (every live offer).
export const resetsLeftTotal = (status: ResetStatus | null | undefined): number => offersOf(status).reduce((n, o) => n + o.resetsLeft, 0)

// A reset was used between two answers: the earlier one had resets left and the later one, a real answer, has
// fewer (2026-11-20: Account 3's full reset went from 1 left to 0 at 12:46, but its weekly 98% stayed on the card
// until the next regular reading, up to 15 minutes later). An unknown answer (null) never counts.
export function resetUsedBetween(before: ResetStatus | null | undefined, after: ResetStatus | null | undefined): boolean {
  if (!after) return false
  const had = resetsLeftTotal(before)
  return had > 0 && resetsLeftTotal(after) < had
}

// A short, safe description of a usage answer's reset block for the log:
// field names, yes/no, reasons, counts, kinds and dates. Never ids, labels,
// tokens or anything about the person.
export function resetShape(body: unknown, now: number = Date.now()): string {
  if (!isObject(body)) return 'answer: not an object'
  const block = body.cedar_ember
  if (block === undefined) return 'cedar_ember: absent'
  if (block === null) return 'cedar_ember: null'
  if (!isObject(block)) return `cedar_ember: ${Array.isArray(block) ? 'list' : typeof block}`
  const word = (v: unknown) => (typeof v === 'string' && /^[a-z0-9_]{1,30}$/.test(v) ? v : v === null || v === undefined ? String(v) : typeof v)
  const raw = Array.isArray(block.grants) ? block.grants : []
  const grants = raw.map(readGrant)
  const parts = [
    `keys=${Object.keys(block).sort().join(',')}`,
    `eligible=${typeof block.eligible === 'boolean' ? block.eligible : typeof block.eligible}`,
    `reason=${word(block.ineligible_reason)}`,
    `grants=${raw.length}`,
    ...grants.map((g, i) =>
      g ? `g${i}=${kindOf(g)}/${g.resetsLeft} left/${g.endsAt && isDate(g.endsAt) ? `ends ${g.endsAt.slice(0, 10)}` : 'no end'}${g.paused ? '/paused' : ''}${g.usableNow ? '/usable now' : ''}${live(g, now) ? '' : '/not live'}` : `g${i}=unreadable`
    ),
    `surface=${word(isObject(block.event_props) ? block.event_props.surface : undefined)}`
  ]
  const tide = body.juniper_tide
  if (isObject(tide)) parts.push(`juniper_tide=eligible ${word(tide.eligible)}/arm ${word(tide.arm)}/available ${word(tide.available)}`)
  return `cedar_ember: ${parts.join(' ')}`
}

// ---- Words ----

// "9 Mar", with the year when it isn't this year ("9 Mar 2027"), so a date months away never reads as past or near.
const day = (iso: string, now = Date.now()) => {
  const d = new Date(iso)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) })
}
/** The same date words for the AI Capacity card's reset line (shared/capacityView.ts claudeResets). */
export const resetDay = day
const kindName = (kind: ResetKind) => (kind === 'full' ? 'Full reset' : '5-hour reset')

export const NO_RESETS = 'No resets right now'
export const RESET_UNKNOWN = 'Usage reset: check on claude.ai'

// Whether the account's row offers "Use reset on <account> →": only when the
// account was read and has a reset. None, or not known (could not be read):
// no link, and nothing that suggests a reset is there.
export const canUseReset = (status: ResetStatus | null | undefined): boolean => status?.state === 'available'

// The words on an account's row, e.g. "Full reset available · use by 22 Oct".
export function resetLine(status: ResetStatus | null | undefined): string {
  if (!status) return RESET_UNKNOWN
  if (status.state === 'none') return NO_RESETS
  const seen = new Set<ResetKind>()
  const parts: string[] = []
  for (const o of offersOf(status)) {
    if (seen.has(o.kind)) continue
    seen.add(o.kind)
    const left = o.resetsLeft > 1 ? ` (${o.resetsLeft} left)` : ''
    parts.push(`${kindName(o.kind)} available${left}${o.useBy ? ` · use by ${day(o.useBy)}` : ''}`)
  }
  return parts.join(' · ')
}

// Which account, in a few words: its email, else its name (cut short if long).
export function resetWho(account: { label: string; email?: string }, max = 40): string {
  const who = account.email || account.label
  return who.length > max ? `${who.slice(0, max - 1)}…` : who
}

// The account row's button and the card's first choice: the account is named.
export const useResetLabel = (account: { label: string; email?: string }) => `Use reset on ${resetWho(account)} →`

// "Use reset on <account> →": only ever from a click on the button. All it does
// is ask for the official usage page to open in an Evani.App window that
// belongs to this account (usageResetWindow.ts), where you use the reset
// yourself. Nothing is used from here.
export function activateReset(account: { id: string }, deps: { open: (accountId: string) => unknown }): boolean {
  deps.open(account.id)
  return true
}

// ---- The card when an account runs out ----

export const NOT_NOW = 'Not now'

export type UsedUp = 'session' | 'week'

// The offer that helps with what's used up: a full reset helps either way, a
// 5-hour reset only with the session limit. Null when none does. With `now`, an offer whose use-by date has passed is
// never one (a status read earlier may still list it): an out-of-date reset is not offered (ORCH-32).
export function offerFor(status: ResetStatus | null | undefined, usedUp: UsedUp, now?: number): ResetOffer | null {
  const offers = offersOf(status).filter((o) => now === undefined || !o.useBy || !(Date.parse(o.useBy) <= now))
  return offers.find((o) => o.kind === 'full') ?? (usedUp === 'session' ? (offers.find((o) => o.kind === 'session') ?? null) : null)
}

// The card's words: "Account 2 has a free full reset (use by 22 Oct). Use it on claude.ai?",
// with "Use reset on <email> →" (recommended) and "Not now".
export function resetCardText(accountLabel: string, offer: ResetOffer, usedUp: UsedUp, email?: string, now?: number) {
  const what = offer.kind === 'full' ? 'full reset' : '5-hour reset'
  const by = offer.useBy ? ` (use by ${day(offer.useBy, now)})` : ''
  return {
    question: `${accountLabel} has a free ${what}${by}. Use it on claude.ai?`,
    reason: `${accountLabel} has used up its ${usedUp === 'session' ? '5-hour session' : 'weekly'} limit. Evani.App never uses a reset by itself.`,
    impact: `Nothing is used unless you use it on claude.ai. Meanwhile ${accountLabel}'s work waits for its limit to reset, or moves to another account as usual.`,
    options: [useResetLabel({ label: accountLabel, email }), NOT_NOW],
    recommended: 0,
    recommendedWhy: 'It opens your usage page on claude.ai in a window signed in as this account, where you use the reset yourself.'
  }
}
