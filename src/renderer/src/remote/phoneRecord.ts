// Stage 5 S7 on the phone page (src/shared/jobPhone.ts; docs/remote.md "The PC's record on the phone"): what this page
// knows about the PC's switch jobs.phone and the PC's record, made once by the phone's window.api (remoteApi.ts):
//   - hello: on each (re)connection the page says what it understands (phone.hello); the PC answers with the switch's
//     mode. An older PC refuses the call: the page then draws exactly as today (mode off). The mode also rides on each
//     activity update (ProjectActivity.jobs.phone), so a flip on the PC reaches an open page with its next update;
//   - fresh or not (PHONE-033): when the link drops, the time of the last update from the PC, for "Last updated HH:MM";
//   - the shadow (and on): the page's own answer for every job, task and card beside the PC's words, the differences
//     reported with jobs.seen (job numbers, field names, fixed labels; at most once every 10 s per project, and only
//     when they changed);
//   - the outbox (switch on): a card answer tapped while the PC is out of reach is kept and sent by itself when it is
//     back (src/shared/phoneOutbox.ts).
// No React and no views here: the views read it through window.api (src/renderer/src/phoneJobs.ts).

import { PHONE_CAPS, PHONE_PROTOCOL, comparePhoneCards, comparePhoneViews, isPhoneMode, phoneDiffKey, type PhoneDiff, type PhoneJobView, type PhoneMode } from '../../../shared/jobPhone'
import { createOutbox, type Outbox } from '../../../shared/phoneOutbox'

export interface PhoneRecordClient {
  call(method: string, args?: unknown[]): Promise<unknown>
  on(channel: string, cb: (...args: unknown[]) => void): () => void
  onStatus(cb: (s: { kind: string }) => void): () => void
  status(): { kind: string }
}

export interface PhoneRecordDeps {
  client: PhoneRecordClient
  storage: { get(key: string): string | null; set(key: string, value: string | null): void }
  pageBuild: () => string | null
  now?: () => number
  later?: (fn: () => void, ms: number) => void
}

export const SEEN_EVERY_MS = 10_000
const OUTBOX_KEY = 'evani.remote.outbox'

export function createPhoneRecord(deps: PhoneRecordDeps) {
  const now = deps.now ?? Date.now
  const later = deps.later ?? ((fn, ms) => void setTimeout(fn, ms))
  let mode: PhoneMode = 'off'
  let lastFromPc: number | null = null // the last activity update (or Threads list) from the PC
  let staleSince: number | null = null // the link dropped: what is shown dates from lastFromPc
  const modeSubs = new Set<() => void>()
  const staleSubs = new Set<() => void>()
  const emit = (subs: Set<() => void>) => subs.forEach((f) => f())
  const setMode = (m: PhoneMode) => {
    if (m === mode) return
    mode = m
    emit(modeSubs)
  }
  const outbox: Outbox = createOutbox({ load: () => deps.storage.get(OUTBOX_KEY), save: (t) => deps.storage.set(OUTBOX_KEY, t), now })

  // ---- hello ----
  const hello = () =>
    deps.client.call('phone.hello', [{ v: PHONE_PROTOCOL, caps: [...PHONE_CAPS], build: deps.pageBuild() }]).then(
      (r) => setMode(isPhoneMode((r as { mode?: unknown } | null)?.mode) ? ((r as { mode: PhoneMode }).mode) : 'off'),
      () => setMode('off') // an older PC: today's way
    )
  deps.client.on('remote:ready', () => void hello())

  // ---- fresh or not ----
  const heard = () => {
    lastFromPc = now()
    if (staleSince !== null) {
      staleSince = null
      emit(staleSubs)
    }
  }
  deps.client.onStatus((s) => {
    if (s.kind === 'ready') {
      if (staleSince !== null) {
        staleSince = null
        emit(staleSubs)
      }
      return
    }
    if (staleSince === null && lastFromPc !== null) {
      staleSince = lastFromPc
      emit(staleSubs)
    }
  })

  // ---- the shadow: the page's own answer beside the PC's ----
  const lastSent = new Map<string, { at: number; key: string }>()
  const pending = new Map<string, PhoneDiff[]>()
  const report = (projectId: string, diffs: PhoneDiff[]) => {
    const key = diffs.map(phoneDiffKey).sort().join('\n')
    const prev = lastSent.get(projectId)
    if (prev && prev.key === key) return
    const wait = prev ? prev.at + SEEN_EVERY_MS - now() : 0
    if (wait > 0) {
      const first = !pending.has(projectId)
      pending.set(projectId, diffs)
      if (first) later(() => { const d = pending.get(projectId); pending.delete(projectId); if (d) report(projectId, d) }, wait)
      return
    }
    lastSent.set(projectId, { at: now(), key })
    void deps.client.call('jobs.seen', [projectId, { build: deps.pageBuild(), diffs: diffs.slice(0, 500) }]).catch(() => {})
  }
  const runsLast = (activity: { runs?: { id?: string; lastAt?: number }[] } | null | undefined) => {
    const m = new Map<string, number>()
    for (const r of activity?.runs ?? []) if (typeof r.id === 'string' && typeof r.lastAt === 'number') m.set(r.id, r.lastAt)
    return m
  }
  const cardDiffs = new Map<string, PhoneDiff[]>()
  deps.client.on('activity:update', (projectId, activity) => {
    heard()
    const jobs = (activity as { jobs?: { phone?: unknown; views?: PhoneJobView[] } } | null)?.jobs
    if (jobs && isPhoneMode(jobs.phone)) setMode(jobs.phone)
    if (typeof projectId !== 'string' || mode === 'off' || !jobs?.views?.length) return
    const last = runsLast(activity as { runs?: { id?: string; lastAt?: number }[] })
    const t = now()
    const diffs = comparePhoneViews(jobs.views, { now: t, lastAt: (task) => Math.max(0, ...task.agentIds.map((id) => last.get(id) ?? 0)) || undefined })
    report(projectId, [...diffs, ...(cardDiffs.get(projectId) ?? [])])
  })

  return {
    mode: (): PhoneMode => mode,
    onMode(cb: () => void): () => void {
      modeSubs.add(cb)
      return () => modeSubs.delete(cb)
    },
    /** The PC's Threads list arrived (a fetch, not an event): the page is fresh. */
    heard,
    staleSince: (): number | null => staleSince,
    onStale(cb: () => void): () => void {
      staleSubs.add(cb)
      return () => staleSubs.delete(cb)
    },
    /** The cards the page holds: their modes beside the PC's (reported with the project's next comparison). */
    cardsSeen(list: readonly { id?: unknown; projectId?: unknown; source?: unknown; phone?: unknown }[]): void {
      if (mode === 'off') return
      const by = new Map<string, typeof list[number][]>()
      for (const c of list) if (typeof c.projectId === 'string') by.set(c.projectId, [...(by.get(c.projectId) ?? []), c])
      for (const [pid, cards] of by) cardDiffs.set(pid, comparePhoneCards(cards))
    },
    outbox,
    hello
  }
}
export type PhoneRecord = ReturnType<typeof createPhoneRecord>
