// Which transcript each helper's context meter reads (contextInfo.ts getThreadContexts), found cheaply.
//
// The window asks for every helper's context every 15 s (ContextMeter.tsx useThreadContexts). The lookup
// used to go by the old sub-agent file name only (transcript.ts agentFile). Helpers now run in conversations
// of their own, so it never found them and searched every account's conversation folders one by one, each
// time: on the owner's PC 13 helpers cost 1,950 file calls and 111 ms of blocked main thread per refresh,
// every one a miss (disk-load investigation, 2026-11-08). Now:
//   - a helper with a run is found through it (its own conversation first: one file check), as every other
//     reader does (transcript.ts runTranscriptFile), chosen by contextInfo.ts;
//   - a helper that still can't be found is not searched for again for MISS_KEEP_MS (the meter just has no
//     reading for it meanwhile; a transcript that appears later is picked up after that).

export const MISS_KEEP_MS = 60_000
export const MISS_MAX = 2000 // remembered misses kept at most (oldest go first)

export function createMissMemory<T = string>(now: () => number = Date.now, keepMs = MISS_KEEP_MS, max = MISS_MAX) {
  const misses = new Map<string, number>() // key -> when it was last not found, oldest first
  const pending = new Map<string, Promise<T | null>>()

  function remember(key: string) {
    misses.set(key, now())
    while (misses.size > max) misses.delete(misses.keys().next().value as string)
  }

  // resolve() runs unless `key` was not found within the last keepMs.
  function find<F>(key: string, resolve: () => F | null | undefined): F | null {
    const t = now()
    const missedAt = misses.get(key)
    if (missedAt !== undefined && t - missedAt < keepMs) return null
    misses.delete(key)
    const found = resolve() ?? null
    if (found) return found
    remember(key)
    return null
  }

  // A slow disk may outlast the polling interval. Share that search and cache
  // only real misses, never failures or hits that may move between accounts.
  function findSoon(key: string, resolve: () => Promise<T | null>): Promise<T | null> {
    const active = pending.get(key)
    if (active) return active
    const missedAt = misses.get(key)
    if (missedAt !== undefined && now() - missedAt < keepMs) return Promise.resolve(null)
    misses.delete(key)
    const lookup = Promise.resolve().then(resolve).then(found => {
      if (found === null) remember(key)
      return found
    }).finally(() => pending.delete(key))
    pending.set(key, lookup)
    return lookup
  }

  return { find, findSoon, size: () => misses.size }
}
