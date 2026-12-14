// Crowns: a creator earns one for steady, trusted work. Change the numbers here only;
// the server, the site and Evani.App all read them from this file. No Node imports.
//
// A crown needs both:
//   - about 100 Trusted items (Trusted or Featured on the Ladder, protocol/stages.ts), and
//   - about 20 uploads in the last 30 days (uploads only: downloads never count toward it).
// The owner account (by handle, see OWNER_HANDLES) also carries an owner crown. Everything
// shown to other people is the @handle (publicName.ts), never a real or display name.

export const CROWN = {
  trustedItems: 100, // Trusted (or Featured) items, listed in the library
  monthlyUploads: 20, // versions published in the last `windowDays` days
  windowDays: 30
} as const

// The owner's @handle (lower case, no "@"). The server can override it with EVANI_OWNER_HANDLES
// (comma separated), so it is config, not something a sign-up can pick up by chance.
export const OWNER_HANDLES: readonly string[] = ['snoaper']

// The TEST stage's owners: the extra handles it is given (its test account) beside the real owner, never in
// place of him, so the owner's own account still opens his pages there (the approval queue's link said
// "Not found" to @snoaper when the list held only the test account: 2026-11-15). Lower case, no "@", once each.
export const withOwnerHandles = (extra: readonly string[] = []): string[] => [
  ...new Set([...OWNER_HANDLES, ...extra].map((h) => h.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))
]

export const isOwnerHandle = (handle: unknown, owners: readonly string[] = OWNER_HANDLES): boolean => {
  const h = typeof handle === 'string' ? handle.trim().replace(/^@/, '').toLowerCase() : ''
  return !!h && owners.some((o) => o.trim().replace(/^@/, '').toLowerCase() === h)
}

// What the server counts for one creator.
export interface CrownFacts {
  trustedItems: number
  uploadsThisMonth: number
  owner: boolean
}

export interface CrownStanding extends CrownFacts {
  crown: boolean // earned the crown (the owner has the owner crown whatever the numbers)
  needTrusted: number
  needUploads: number
  moreTrusted: number // still to go (0 when done)
  moreUploads: number
  windowDays: number
}

export function crownStanding(f: CrownFacts): CrownStanding {
  const trustedItems = Math.max(0, Math.floor(f.trustedItems) || 0)
  const uploadsThisMonth = Math.max(0, Math.floor(f.uploadsThisMonth) || 0)
  const moreTrusted = Math.max(0, CROWN.trustedItems - trustedItems)
  const moreUploads = Math.max(0, CROWN.monthlyUploads - uploadsThisMonth)
  return {
    trustedItems,
    uploadsThisMonth,
    owner: !!f.owner,
    crown: moreTrusted === 0 && moreUploads === 0,
    needTrusted: CROWN.trustedItems,
    needUploads: CROWN.monthlyUploads,
    moreTrusted,
    moreUploads,
    windowDays: CROWN.windowDays
  }
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

// The short label shown next to a handle ('' for none).
export const crownLabel = (s: Pick<CrownStanding, 'owner' | 'crown'>): string => (s.owner ? 'Owner' : s.crown ? 'Crown' : '')
export const crownMark = (s: Pick<CrownStanding, 'owner' | 'crown'>): string => (s.owner || s.crown ? '♛' : '')

// Plain words for the person's own progress (Settings > Evani library).
export function crownWords(s: CrownStanding, own = true): string {
  if (s.owner) return own ? 'You are the owner of Evani, so the owner crown is yours.' : 'The owner of Evani.'
  if (s.crown) return `${own ? 'You have' : 'They have'} a crown: ${plural(s.trustedItems, 'Trusted item', 'Trusted items')} and ${plural(s.uploadsThisMonth, 'upload', 'uploads')} in the last ${s.windowDays} days.`
  const parts: string[] = []
  if (s.moreTrusted) parts.push(`${plural(s.moreTrusted, 'more Trusted item', 'more Trusted items')} (${s.trustedItems} of ${s.needTrusted})`)
  if (s.moreUploads) parts.push(`${plural(s.moreUploads, 'more upload', 'more uploads')} in ${s.windowDays} days (${s.uploadsThisMonth} of ${s.needUploads})`)
  return `${own ? 'To earn a crown you need' : 'Still needs'} ${parts.join(' and ')}.`
}

// UTC day key, "2026-10-12": uploads are counted a day at a time.
export const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

// The day keys that make up "the last 30 days" ending now (today and the 29 before).
export function windowDays(now: number, days: number = CROWN.windowDays): string[] {
  const out: string[] = []
  for (let i = 0; i < days; i++) out.push(dayKey(now - i * 24 * 60 * 60 * 1000))
  return out
}
