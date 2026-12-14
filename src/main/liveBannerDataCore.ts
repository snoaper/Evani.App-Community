// The Live Stream banner's live numbers, without Electron (src/main/liveBanner.ts wires it to
// YouTube and the Evani server; tests/liveBannerData.test.mjs runs it with made-up sources).
//
//   - Only what a banner in use binds is fetched (bannerDataKeys), and YouTube's subscribers and
//     live viewers only when the owner has ticked them.
//   - About every 5 minutes while the studio is open or live, and once when the stream goes live.
//     YouTube costs 1 unit a call from the daily 10,000: 288 a day per number.
//   - A source that isn't connected (YouTube not signed in, not live yet, the Evani Center on
//     another PC or another account) is "unavailable" and the banner shows its fallback
//     ("Unavailable"). A call that fails keeps the last value (stale) until the next one.
//   - Values only: the store never holds or passes on a token. The fetchers are given to it.
//
// Our own code.

import type { BannerValue } from '../shared/liveBanner'

export const BANNER_REFRESH_MS = 5 * 60_000

export type EvaniCounts = { liveNow: number; last24h: number; last7d: number; people30d: number; trialStarts30d: number; activeTrials: number }
export type SourceAnswer<T> = { ok: true; value: T } | { ok: false; why: string; offline?: boolean } // offline: not connected (no stale value kept)

export interface BannerDataDeps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  youtubeSubscribers(): Promise<SourceAnswer<{ subscribers: number | null; hidden: boolean }>>
  youtubeViewers(videoId: string): Promise<SourceAnswer<number | null>>
  evaniCounts(): Promise<SourceAnswer<EvaniCounts>>
  onChange(): void
  refreshMs?: number
}

export interface BannerWants {
  keys: readonly string[] // the data keys the banners in use read
  optIn: { subscribers: boolean; viewers: boolean }
  liveVideoId: string | null // the broadcast, while live
}

const EVANI_KEYS: Record<keyof EvaniCounts, string> = {
  liveNow: 'evani.liveNow',
  last24h: 'evani.last24h',
  last7d: 'evani.last7d',
  people30d: 'evani.people30d',
  trialStarts30d: 'evani.trialStarts30d',
  activeTrials: 'evani.activeTrials'
}

export function createBannerData(d: BannerDataDeps) {
  const values = new Map<string, BannerValue>()
  const every = d.refreshMs ?? BANNER_REFRESH_MS
  let wants: BannerWants = { keys: [], optIn: { subscribers: false, viewers: false }, liveVideoId: null }
  let timer: unknown = null
  let running = false
  let again = false
  let lastFetch = 0
  let stopped = false
  let calls = 0 // fetches made (tests count them)

  const set = (key: string, v: BannerValue): boolean => {
    const old = values.get(key)
    if (old && old.value === v.value && old.state === v.state && old.why === v.why) return false
    values.set(key, v)
    return true
  }
  const unavailable = (key: string, why: string) => set(key, { value: null, state: 'unavailable', at: null, why })
  // A failed call: the last value stays, marked stale; never had one: unavailable.
  const failed = (key: string, why: string, offline?: boolean) => {
    const old = values.get(key)
    if (!offline && old && old.value !== null && old.state !== 'unavailable') return set(key, { ...old, state: 'stale', why })
    return unavailable(key, why)
  }
  const wanted = (key: string) => wants.keys.includes(key)

  async function fetchAll(): Promise<void> {
    if (running) {
      again = true
      return
    }
    running = true
    let changed = false
    try {
      const at = d.now()
      lastFetch = at
      const jobs: Promise<void>[] = []
      if (wanted('youtube.subscribers')) {
        if (!wants.optIn.subscribers) changed = unavailable('youtube.subscribers', 'Tick “Show subscribers” to show it.') || changed
        else
          jobs.push(
            (calls++, d.youtubeSubscribers()).then((r) => {
              if (!r.ok) changed = failed('youtube.subscribers', r.why, r.offline) || changed
              else if (r.value.hidden) changed = unavailable('youtube.subscribers', 'The channel hides its subscriber count.') || changed
              else if (r.value.subscribers === null) changed = failed('youtube.subscribers', 'YouTube didn’t say.') || changed
              else changed = set('youtube.subscribers', { value: r.value.subscribers, state: 'fresh', at }) || changed
            })
          )
      }
      if (wanted('youtube.liveViewers')) {
        if (!wants.optIn.viewers) changed = unavailable('youtube.liveViewers', 'Tick “Show live viewers” to show it.') || changed
        else if (!wants.liveVideoId) changed = unavailable('youtube.liveViewers', 'Only while live.') || changed
        else {
          const id = wants.liveVideoId
          jobs.push(
            (calls++, d.youtubeViewers(id)).then((r) => {
              if (!r.ok) changed = failed('youtube.liveViewers', r.why, r.offline) || changed
              else if (r.value === null) changed = failed('youtube.liveViewers', 'YouTube isn’t sharing the count yet.') || changed
              else changed = set('youtube.liveViewers', { value: r.value, state: 'fresh', at }) || changed
            })
          )
        }
      }
      if (Object.values(EVANI_KEYS).some(wanted))
        jobs.push(
          (calls++, d.evaniCounts()).then((r) => {
            for (const [field, key] of Object.entries(EVANI_KEYS) as [keyof EvaniCounts, string][]) {
              if (!wanted(key)) continue
              if (!r.ok) changed = failed(key, r.why, r.offline) || changed
              else changed = set(key, { value: r.value[field], state: 'fresh', at }) || changed
            }
          })
        )
      await Promise.all(jobs.map((j) => j.catch(() => undefined)))
    } finally {
      running = false
    }
    if (changed && !stopped) d.onChange()
    if (again && !stopped) {
      again = false
      await fetchAll()
    }
  }

  function arm(): void {
    if (timer) d.clearTimer(timer)
    timer = null
    if (stopped || !wants.keys.some((k) => k.startsWith('youtube.') || k.startsWith('evani.'))) return
    const wait = Math.max(0, lastFetch + every - d.now())
    timer = d.setTimer(() => {
      timer = null
      void fetchAll().finally(arm)
    }, wait)
  }

  return {
    // What the banners in use read now. New keys are fetched at once; the rest keep their pace.
    want(next: BannerWants): Promise<void> {
      stopped = false
      const fresh = next.keys.filter((k) => !wants.keys.includes(k))
      const tick = next.optIn.subscribers !== wants.optIn.subscribers || next.optIn.viewers !== wants.optIn.viewers
      const liveChanged = next.liveVideoId !== wants.liveVideoId
      wants = { keys: [...next.keys], optIn: { ...next.optIn }, liveVideoId: next.liveVideoId }
      const p = fresh.length || tick || (liveChanged && next.liveVideoId === null) || !lastFetch ? fetchAll() : Promise.resolve()
      return p.finally(arm)
    },
    // The stream just went live: once now, then every 5 minutes again.
    goLive(videoId: string): Promise<void> {
      wants = { ...wants, liveVideoId: videoId }
      return fetchAll().finally(arm)
    },
    // A value Evani.App knows itself (the stream's title and tagline, the app's version, the
    // channel's name): no fetch.
    setLocal(key: string, value: string | number | null): void {
      const ok = value !== null && value !== ''
      if (set(key, ok ? { value, state: 'fresh', at: d.now() } : { value: null, state: 'unavailable', at: null, why: 'Not set.' }) && !stopped) d.onChange()
    },
    values(): Record<string, BannerValue> {
      return Object.fromEntries(values)
    },
    calls: () => calls,
    stop(): void {
      stopped = true
      if (timer) d.clearTimer(timer)
      timer = null
    }
  }
}
export type BannerData = ReturnType<typeof createBannerData>
