// The limit on a custom tab's bridge calls (customTabsCore.ts call(); docs/custom-tabs.md "Rate limit").
//
// It stops a runaway tab (a loop calling storage or tools), not a tab starting up. So:
//  - Calls are counted per tab, project and COPY: the tab's visible page, its background copy (kept for an open run) and each
//    hidden action copy have their own count, so one copy's burst never refuses another copy's call.
//  - Starting work (agents.start, send, stop, pictures, files, Go) has its own small count per tab and project, so a flood of
//    storage reads or status polls can never refuse the one start a tab really wants.
//  - A copy that has just (re)loaded asks evani/initialize: that starts its count afresh, so the old copy's burst is not held
//    against the new one. (A copy that calls initialize in a loop gains nothing: it can do that only once per RESET_MIN_MS.)
//  - A tab's own storage and the cheap local reads (evani/storage/get, set, keys; initialize, capabilities, env) never spend
//    those counts: they have their own, much larger budget per copy ('local'). A reload must always be able to read its own
//    data back, even straight after a burst of ordinary calls (a refused read made a tab start from an empty record, and its
//    next save overwrote the stored one). A loop on storage is still stopped, only far later.
//  - Picture and file reads (evani/files/read, files/list, the Evani.commons global ratings and their round pictures) have a
//    count of their own too ('read'): a tab opening with many columns asks for every reference and round picture at once,
//    and those reads used up the ordinary count, so some pictures were refused and stayed blank until the tab was reopened
//    (custom-tabs.log, 2026-11-07: 31 files/read in 0.7 s, then six refused). A read loop is still stopped, only later.
//  - A refusal says when to retry: error.data { reason: "rate", retryAfterMs }.
//
// No Electron: tests/tabRate.test.mjs.

export const RATE_WINDOW_MS = 10_000
export const RATE_MAX = 60 // ordinary calls per copy per window
export const RATE_MAX_LOCAL = 600 // storage and cheap local reads per copy per window (a count of their own)
export const RATE_MAX_READ = 300 // picture and file reads per copy per window (a count of their own)
export const RATE_MAX_WORK = 20 // calls that start, change or stop work, per tab and project per window
export const RESET_MIN_MS = 3_000
const SWEEP_AT = 200 // buckets kept before the empty ones are dropped

export type RateKind = 'call' | 'work' | 'local' | 'read'

export interface RateVerdict {
  ok: boolean
  retryAfterMs: number // 0 when ok
}

export function createTabRate(now: () => number, opts: { window?: number; max?: number; maxWork?: number; maxLocal?: number; maxRead?: number; resetMin?: number } = {}) {
  const windowMs = opts.window ?? RATE_WINDOW_MS
  const max = opts.max ?? RATE_MAX
  const maxWork = opts.maxWork ?? RATE_MAX_WORK
  const maxLocal = opts.maxLocal ?? RATE_MAX_LOCAL
  const maxRead = opts.maxRead ?? RATE_MAX_READ
  const resetMin = opts.resetMin ?? RESET_MIN_MS
  const buckets = new Map<string, number[]>()
  const resetAt = new Map<string, number>()

  function sweep(t: number): void {
    if (buckets.size < SWEEP_AT) return
    for (const [k, list] of buckets) if (!list.some((x) => t - x < windowMs)) buckets.delete(k)
    for (const [k, at] of resetAt) if (t - at >= resetMin) resetAt.delete(k)
  }

  // `copy`: 'page', 'bg', or 'run:<id>' (which copy of the tab made the call).
  function take(tab: string, project: string, copy: string, kind: RateKind = 'call'): RateVerdict {
    const t = now()
    sweep(t)
    const key = kind === 'work' ? `${tab}|${project}|work` : kind === 'call' ? `${tab}|${project}|${copy}` : `${tab}|${project}|${copy}|${kind}`
    const limit = kind === 'work' ? maxWork : kind === 'local' ? maxLocal : kind === 'read' ? maxRead : max
    const list = (buckets.get(key) ?? []).filter((x) => t - x < windowMs)
    if (list.length >= limit) {
      buckets.set(key, list)
      // When the oldest call leaves the window there is room again (a little more, so the retry isn't refused on the edge).
      return { ok: false, retryAfterMs: Math.min(windowMs, Math.max(250, list[0] + windowMs - t + 50)) }
    }
    list.push(t)
    buckets.set(key, list)
    return { ok: true, retryAfterMs: 0 }
  }

  // A copy of the tab said evani/initialize: it just loaded, so its count starts afresh (at most once per resetMin).
  function loaded(tab: string, project: string, copy: string): void {
    const t = now()
    const key = `${tab}|${project}|${copy}`
    const last = resetAt.get(key)
    if (last !== undefined && t - last < resetMin) return
    resetAt.set(key, t)
    buckets.delete(key)
    buckets.delete(`${key}|local`)
    buckets.delete(`${key}|read`)
  }

  // The tab went (removed): nothing of it is kept.
  function forget(tab: string): void {
    for (const k of [...buckets.keys()]) if (k.startsWith(`${tab}|`)) buckets.delete(k)
    for (const k of [...resetAt.keys()]) if (k.startsWith(`${tab}|`)) resetAt.delete(k)
  }

  return { take, loaded, forget, size: () => buckets.size }
}

export type TabRate = ReturnType<typeof createTabRate>

// Which methods start, change or stop work: they are counted apart from the reads and polls.
export const WORK_METHODS: readonly string[] = [
  'evani/agents/start',
  'evani/agents/send',
  'evani/agents/stop',
  'evani/notify',
  'evani/images/generate',
  'evani/run/start',
  'evani/run/end',
  'evani/service/start', // E.Mesh's Start and Install (src/shared/emeshService.ts)
  'evani/service/install'
]
// A tab's own data and the cheap, local, read-only answers: never refused by the limit meant for costly or outward calls.
export const LOCAL_METHODS: readonly string[] = [
  'evani/images/style', // a style's reference picture for a brief: a local read
  'evani/storage/get',
  'evani/storage/set',
  'evani/storage/keys',
  'evani/initialize',
  'evani/capabilities',
  'evani/env',
  // E.Mesh's state (one launcher call a second at most, whatever is asked: emeshServiceCore.ts) and its Stop, which always
  // goes through at once (the owner, 2026-12-07: people may need to stop it quickly).
  'evani/service/status',
  'evani/service/stop'
]
// Reading pictures and files from this PC: many at once when a tab opens, never outward, never starting work.
// The tab's own helper and ability polls (agents.list, agents.status, abilities) are local reads of Evani.App's own records
// too: on the ordinary count, a tab polling its helpers every second used it up, and the one list read that guards an
// author's start was refused (Evani.commons, 2026-11-23: columns 69, 73, 77 and 83 stopped on "could not read Evani.App's
// helper list"; custom-tabs.log -32005 on evani/agents/list).
export const READ_METHODS: readonly string[] = ['evani/files/read', 'evani/files/list', 'evani/commons/assets', 'evani/commons/asset-picture', 'evani/commons/mine/picture', 'evani/commons/asset-states', 'evani/commons/tree-state', 'evani/commons/state', 'evani/commons/file', 'evani/agents/list', 'evani/agents/status', 'evani/abilities']
export const rateKindOf = (method: string): RateKind =>
  WORK_METHODS.includes(method) ? 'work' : LOCAL_METHODS.includes(method) ? 'local' : READ_METHODS.includes(method) ? 'read' : 'call'
