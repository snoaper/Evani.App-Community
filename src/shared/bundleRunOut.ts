// "Continue until usage runs out (all jobs)": the owner's Evani-wide usage choice; the rule is OWN-15 (src/shared/bible/owner.ts).
// Saved in settings.bundleRunOut; it ends by itself at bundleRunOutEnds or when turned off in Settings.
// Electron-free: main (claudePlacement.ts, bundleFallback.ts) and the renderer (AccountsPanel.tsx) both read it.
export interface BundleRunOut {
  since: number // when he picked it
  until: number // when it ends by itself: the bundle's next weekly reset
}
// No weekly reset known (no fresh reading): it lasts a week at most.
export const BUNDLE_RUN_OUT_MAX_MS = 7 * 24 * 3600_000
export const BUNDLE_RUN_OUT_LABEL = 'Continue until usage runs out (all jobs)'
export const BUNDLE_RUN_OUT_BUTTON = 'Continue for all jobs'
export const BUNDLE_RUN_OUT_DESCRIPTION = 'Evani keeps starting work on the account with the most room, for every job, and still pauses safely at your limit.'

// Is the policy on now? Anything malformed is off.
export function bundleRunOutOn(p: unknown, now: number): p is BundleRunOut {
  if (!p || typeof p !== 'object') return false
  const { since, until } = p as Partial<BundleRunOut>
  return typeof since === 'number' && typeof until === 'number' && Number.isFinite(until) && until > now
}

interface WeekLimit { label: string; resetsAt?: string; model?: string }
interface BundleReading { provider?: string; status?: string; claudeUsage?: { limits?: readonly WeekLimit[] } | null }
// The account's own weekly window ("Week" or "Week (all models)"), never one model's own share ("Week · Fable").
const accountWeek = (l: WeekLimit) => !l.model && (l.label === 'Week' || /^Week\s*\(all models\)$/i.test(l.label))
// When it ends: the next general weekly reset of any signed-in Claude account in the bundle, the first one that
// gives real room back. A week at most; a reset already past in an old reading doesn't count.
export function bundleRunOutEnds(readings: readonly BundleReading[], now: number): number {
  let first = Infinity
  for (const a of readings) {
    if ((a.provider ?? 'claude') !== 'claude' || a.status === 'signed-out') continue
    for (const l of a.claudeUsage?.limits ?? []) {
      if (!accountWeek(l) || !l.resetsAt) continue
      const at = Date.parse(l.resetsAt)
      if (Number.isFinite(at) && at > now && at < first) first = at
    }
  }
  return Math.min(first, now + BUNDLE_RUN_OUT_MAX_MS)
}
// Plain words for when it ends ("Sun 30 Nov, 02:01"), in the computer's own time.
export function bundleRunOutWhen(until: number): string {
  return new Date(until).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}
// The line the chat shows when he picks it.
export function bundleRunOutNotice(until: number): string {
  return `Continuing until usage runs out for all jobs, as you chose, until your bundle's weekly usage resets (${bundleRunOutWhen(until)}). ` +
    'Every project now starts work on the account with the most real room, without holding room back for other work, and this question won’t be asked meanwhile. ' +
    'It still pauses safely at your usage limit and carries on by itself when there is room. Turn it off in Settings › Accounts & plan › AI accounts.'
}
// What a card that was still waiting says when it closes because of it.
export const BUNDLE_RUN_OUT_SETTLED = 'You chose to continue until usage runs out for all jobs, so this work starts now on the account with the most room. It still pauses safely at your usage limit.'
