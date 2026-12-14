// Evani.commons server READS that survive a burst limit (Electron-free; used by commonsCore.ts).
//
// Why: the Evani server is one Lambda behind an HTTP API, and the AWS account's Lambda limit is 10 at once (checked
// 2026-11-10: AWS/Lambda ConcurrentExecutions peaked at 10 and Throttles were 8 at 08:40 UTC, the minute the tab sent
// 17 item checks together). The 11th request in flight is turned away with HTTP 503 {"message":"Service Unavailable"}.
// The tab showed that as "couldn't check: Service Unavailable". So every commons READ here:
//   - runs through a small cap (READS_AT_ONCE), items before pictures;
//   - is tried again a few times with back-off when the server says busy (429, 502, 503, 504): bounded, then it fails
//     plainly (busyWords), never hidden, never endless;
//   - is shared with an identical read already in flight, and briefly remembered (a short time for the JSON, longer for
//     pictures), so a tab check never asks the server for the same thing twice.
// Only GET reads come through here. Uploads, shares and approvals never do (they are not retried; Bible REPO-09).

export const READS_AT_ONCE = 3
export const READ_RETRY_DELAYS_MS: readonly number[] = [400, 1200, 3000] // 4 tries in all
export const READ_JSON_TTL_MS = 10_000
export const READ_PICTURE_TTL_MS = 10 * 60_000
export const READ_MISS_TTL_MS = 20_000 // a picture that wasn't there (or failed) isn't asked again for a moment
const CACHE_BYTES = 24 * 1024 * 1024
const CACHE_ENTRIES = 400

export type ReadPriority = 'first' | 'later'

export interface ReadsDeps {
  now(): number
  sleep?(ms: number): Promise<void>
  log?(line: string): void
  atOnce?: number
  delaysMs?: readonly number[]
}

// A server answer that says "too many at once / busy", which passes by itself.
export function isBusyError(e: unknown): boolean {
  const s = (e as { status?: unknown })?.status
  if (typeof s === 'number') return s === 429 || s === 502 || s === 503 || s === 504
  return /\b(429|502|503|504)\b|Service Unavailable|Too Many Requests/i.test(String((e as Error)?.message ?? ''))
}

// What the owner reads when the server stayed busy through every try.
export function busyWords(e: unknown, tries: number): string {
  const s = (e as { status?: unknown })?.status
  return `The Evani server is busy${typeof s === 'number' ? ` (${s})` : ''} and didn’t answer after ${tries} ${tries === 1 ? 'try' : 'tries'}. Nothing is wrong with the item; try again in a minute.`
}

const sizeOf = (v: unknown): number => (typeof v === 'string' ? v.length : v === null || v === undefined ? 16 : 4096)

export function createReads(d: ReadsDeps) {
  const limit = Math.max(1, d.atOnce ?? READS_AT_ONCE)
  const delays = d.delaysMs ?? READ_RETRY_DELAYS_MS
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => void setTimeout(r, ms).unref?.()))
  let active = 0
  const queues: Record<ReadPriority, Array<() => void>> = { first: [], later: [] }
  const flying = new Map<string, Promise<unknown>>()
  const cache = new Map<string, { at: number; ttl: number; bytes: number; value: unknown }>()
  let cacheBytes = 0

  const acquire = (p: ReadPriority): Promise<void> =>
    new Promise((resolve) => {
      const go = () => {
        active++
        resolve()
      }
      if (active < limit) go()
      else queues[p].push(go)
    })
  const release = () => {
    active--
    const next = queues.first.shift() ?? queues.later.shift()
    if (next) next()
  }

  // One read, through the cap, tried again (bounded) when the server is busy. Any other failure goes straight up as it was.
  async function run<T>(what: string, fn: () => Promise<T>, priority: ReadPriority = 'first'): Promise<T> {
    const tries = delays.length + 1
    for (let i = 0; ; i++) {
      await acquire(priority)
      try {
        return await fn()
      } catch (e) {
        if (!isBusyError(e)) throw e
        if (i >= delays.length) {
          d.log?.(`[commons] ${what}: the server stayed busy through ${tries} tries`)
          const out = new Error(busyWords(e, tries)) as Error & { code?: string; status?: number; busy: true }
          const o = e as { code?: string; status?: number }
          if (o.code) out.code = o.code
          if (o.status) out.status = o.status
          out.busy = true
          throw out
        }
        d.log?.(`[commons] ${what}: the server was busy, trying again in ${delays[i]} ms (${i + 1} of ${delays.length})`)
      } finally {
        release()
      }
      await sleep(delays[i] + Math.floor(Math.random() * 120))
    }
  }

  function remember(key: string, value: unknown, ttl: number) {
    const old = cache.get(key)
    if (old) cacheBytes -= old.bytes
    const bytes = sizeOf(value)
    cache.set(key, { at: d.now(), ttl, bytes, value })
    cacheBytes += bytes
    for (const k of cache.keys()) {
      if (cache.size <= CACHE_ENTRIES && cacheBytes <= CACHE_BYTES) break
      if (k === key) continue
      cacheBytes -= cache.get(k)!.bytes
      cache.delete(k)
    }
  }

  // An identical read already on its way is joined; one answered a moment ago is reused (unless `fresh`). Failures are
  // never remembered: the next ask goes to the server again.
  function once<T>(key: string, fn: () => Promise<T>, o: { ttlMs: number; fresh?: boolean; missTtlMs?: number }): Promise<T> {
    if (!o.fresh) {
      const hit = cache.get(key)
      if (hit && d.now() - hit.at < hit.ttl) return Promise.resolve(hit.value as T)
    }
    const going = flying.get(key)
    if (going) return going as Promise<T>
    const p = fn()
      .then((v) => {
        remember(key, v, v === null || v === undefined ? (o.missTtlMs ?? o.ttlMs) : o.ttlMs)
        return v
      })
      .finally(() => void flying.delete(key))
    flying.set(key, p)
    return p
  }

  return { run, once, stats: () => ({ active, queued: queues.first.length + queues.later.length, cached: cache.size, flying: flying.size }) }
}

export type CommonsReads = ReturnType<typeof createReads>
