// A small memory for lookups that walk the disk (freeze fix, 2026-12-09): the answer is found off the main thread's
// blocking path (an async `find`), kept for a short time, and a lookup already on its way is shared, never started
// twice. The main thread then reads the answer at once (peek) instead of walking folders for it on every pass.
//
// Why: the owner saw Evani.App freeze for 14 s and 17 s on 9 Dec 2026 (health.log stall stacks): the delivery check
// looked for a worker's transcript by listing every session folder of every account every 4 s (queueControl.ts), and
// the kit review looked for the Evani.Dev engine above every project every 10 s (kitReview.ts), both with blocking
// file calls while Defender and the search indexer held the disk. No Electron: tests/mainThreadSyncWalks.test.mjs.

export interface LookupCacheOptions<V> {
  find(key: string): Promise<V>
  // How long an answer stays fresh (ms); may differ by answer (a miss is looked for again sooner than a hit).
  freshMs(value: V): number
  max?: number // answers kept at most (oldest go first)
  now?: () => number
}

export interface LookupCache<V> {
  // The kept answer, if any, and whether it is still fresh. Never touches the disk.
  peek(key: string): { value: V; fresh: boolean } | undefined
  // A fresh kept answer, else the lookup on its way, else a new lookup.
  get(key: string): Promise<V>
  // Keep an answer found another way (a test copy's own synchronous look).
  set(key: string, value: V): void
  forget(key: string): void
  size(): number
}

export function createLookupCache<V>(o: LookupCacheOptions<V>): LookupCache<V> {
  const now = o.now ?? Date.now
  const max = o.max ?? 5000
  const kept = new Map<string, { value: V; at: number }>()
  const going = new Map<string, Promise<V>>()

  const set = (key: string, value: V): void => {
    kept.delete(key)
    kept.set(key, { value, at: now() })
    while (kept.size > max) kept.delete(kept.keys().next().value as string)
  }

  const peek = (key: string): { value: V; fresh: boolean } | undefined => {
    const k = kept.get(key)
    return k ? { value: k.value, fresh: now() - k.at < o.freshMs(k.value) } : undefined
  }

  const get = (key: string): Promise<V> => {
    const k = peek(key)
    if (k?.fresh) return Promise.resolve(k.value)
    const on = going.get(key)
    if (on) return on
    const p = (async () => {
      try {
        const value = await o.find(key)
        set(key, value)
        return value
      } finally {
        going.delete(key)
      }
    })()
    going.set(key, p)
    return p
  }

  return {
    peek,
    get,
    set,
    forget: (key) => void kept.delete(key),
    size: () => kept.size
  }
}

// A synchronous status view must never wait on disk. Keep its last value
// while refreshing, and notify views once only when the answer changes.
export function createViewLookup<V>(o: LookupCacheOptions<V>, changed: () => void): (key: string) => V | undefined {
  const cache = createLookupCache(o)
  const refreshing = new Set<string>()
  return (key) => {
    const previous = cache.peek(key)
    if (!previous?.fresh && !refreshing.has(key)) {
      refreshing.add(key)
      void cache.get(key).then(value => {
        if (!Object.is(previous?.value, value)) changed()
      }).catch(() => { /* preserve the last reading and retry on the next request */ })
        .finally(() => refreshing.delete(key))
    }
    return previous?.value
  }
}

// Every `each` steps, a turn of the event loop for everything else (a long sweep that reads many small files).
export function createYielder(each: number, turn: () => Promise<void> = () => new Promise((r) => setImmediate(r))): () => Promise<void> {
  let n = 0
  return async () => {
    if (++n % each === 0) await turn()
  }
}
