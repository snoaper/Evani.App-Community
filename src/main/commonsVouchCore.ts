// Evani.commons engine vouching by itself, while Evani.App runs (docs/evani-commons.md 8.4; Electron-free).
//
// The server takes a round only when it can build the round's engine commit: the deploy's list plus the commits the
// check worker vouched for (platform/server/src/commons.ts engineKnown). A round made on a newer commit is refused and
// the commit noted as wanted; until 2026-11-12 the only thing that vouched was the worker script run by hand or by a
// daily schedule, so a round made on today's engine waited up to a day ("The server has no engine pack for engine
// commit dd39fcef058d…"). Now Evani.App runs one light look (`commons-worker-test.mjs --vouch-wanted`) every
// VOUCH_EVERY_MS and soon after each engine refusal it sees.
//
// What this never changes (the server's own rules): only the commits the server itself lists as wanted, and only
// those Evani.Dev's repository has, are vouched for (vouchEngines in that script); the commit a refusal names is a
// hint for the log, never passed on. The server still renders every version itself, never trusts uploaded pictures,
// and still holds every send for the owner's approval.

export const VOUCH_EVERY_MS = 10 * 60 * 1000 // the steady look
export const VOUCH_KICK_GAP_MS = 2 * 60 * 1000 // after a refusal: at most one extra look this often (sends retry in bursts)
export const VOUCH_FIRST_MS = 60 * 1000 // the first look after start, once the app has settled
export const VOUCH_SLOW_MS = 60 * 60 * 1000 // after VOUCH_SLOW_AFTER failed looks in a row (no AWS profile, no network)
export const VOUCH_SLOW_AFTER = 3

export interface VoucherDeps {
  // One look: runs the vouch pass and says how it went (a short plain line for the log).
  run(): Promise<{ ok: boolean; line?: string }>
  now(): number
  later(fn: () => void, ms: number): { cancel(): void }
  log?(line: string): void
}

export interface EngineVoucher {
  start(): void
  stop(): void
  // A send was refused for this engine commit (12 hex, from the reason): look again soon.
  kick(commit?: string): void
  state(): { running: boolean; looks: number; lastAt: number | null; lastOk: boolean | null; pending: boolean; failedInARow: number }
}

export function createEngineVoucher(d: VoucherDeps): EngineVoucher {
  let started = false
  let running = false
  let looks = 0
  let lastAt: number | null = null
  let lastOk: boolean | null = null
  let again = false // a kick came in while a look ran: one more look after it
  let failedInARow = 0
  let steady: { cancel(): void } | null = null
  let soon: { cancel(): void } | null = null

  const schedule = (ms: number) => {
    steady?.cancel()
    steady = d.later(() => void look('timer'), ms)
  }

  async function look(why: string): Promise<void> {
    if (!started) return
    if (running) {
      if (why !== 'timer') again = true
      return
    }
    running = true
    soon?.cancel()
    soon = null
    lastAt = d.now()
    looks++
    try {
      const r = await d.run()
      lastOk = r.ok
      // A failure is logged once per run of failures, and again when it clears (no log storm every 10 minutes).
      if (r.ok ? r.line || failedInARow : !failedInARow) d.log?.(`[commons] engine vouching (${why}): ${r.line ?? (r.ok ? 'working again' : 'failed')}`)
    } catch (e) {
      lastOk = false
      if (!failedInARow) d.log?.(`[commons] engine vouching (${why}) failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`)
    } finally {
      running = false
    }
    failedInARow = lastOk ? 0 : failedInARow + 1
    if (!started) return
    schedule(failedInARow >= VOUCH_SLOW_AFTER ? VOUCH_SLOW_MS : VOUCH_EVERY_MS)
    if (again) {
      again = false
      kick()
    }
  }

  function kick(commit?: string): void {
    if (!started) return
    if (commit) d.log?.(`[commons] a send was refused for engine commit ${String(commit).slice(0, 12)}; looking at what the server waits for`)
    if (running) {
      again = true
      return
    }
    if (soon) return // one extra look is already on its way
    const wait = lastAt === null ? 0 : Math.max(0, lastAt + VOUCH_KICK_GAP_MS - d.now())
    soon = d.later(() => {
      soon = null
      void look('refusal')
    }, wait)
  }

  return {
    start() {
      if (started) return
      started = true
      schedule(VOUCH_FIRST_MS)
    },
    stop() {
      started = false
      steady?.cancel()
      soon?.cancel()
      steady = soon = null
    },
    kick,
    state: () => ({ running, looks, lastAt, lastOk, pending: !!soon, failedInARow })
  }
}

// Whether this PC is the one that vouches: the owner's check-worker PC has the worker script (this repository) and
// Evani.Dev's repository. Any other install has neither and never runs anything. (The worker key is read by the script
// from the stack's own secret with the `evani` AWS profile; Evani.App never reads AWS or key files itself. A PC with
// both repositories but no such profile just fails its looks, and the voucher then looks only hourly: VOUCH_SLOW_MS.)
// `exists` is injected (tests); the app passes the real file system.
export interface VoucherPlace {
  script: string
  engine: string
}
export function voucherPlace(o: {
  scripts: readonly string[] // candidate paths of platform/scripts/commons-worker-test.mjs, first found wins
  engine: string // Evani.Dev's repository (EVANI_DEV or C:/VibeArea/Evani.Dev)
  exists(p: string): boolean
  off?: boolean // a test instance (headless, smoke test) or switched off (EVANI_COMMONS_VOUCH=0)
}): VoucherPlace | string {
  if (o.off) return 'off in this instance'
  const script = o.scripts.find((p) => !!p && o.exists(p))
  if (!script) return 'no commons worker script on this PC'
  if (!o.engine || !o.exists(o.engine)) return `no Evani.Dev repository at ${o.engine}`
  return { script, engine: o.engine }
}
