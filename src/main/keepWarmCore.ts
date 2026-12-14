// Keep-warm pings, the scheduler (per project, off by default). Electron-free:
// tests drive it with a fake clock and stand-in session functions
// (tests/cacheWarmth.test.mjs); keepWarm.ts wires it to the real chat.
//
// The rules (src/shared/cacheWarmth.ts has the numbers; the design follows
// cache-tax by Karan Bansal, MIT, ideas only):
//   - Armed only after a real turn wrote the cache, and only on a 1-hour cache.
//   - Each ping goes a little before the cache would expire, and only while the
//     clock says it's still warm: a cold cache is never pinged (that would pay
//     the full write for nothing). A late timer (sleep) re-checks the clock.
//   - No pings after three hours from your last real activity in the chat.
//   - Never while a turn runs, while the chat is closed, held (usage limit,
//     paused, updating) or the setting is off.
//   - Every ping's usage is checked: it must have read from the cache and written
//     under 10% of what it read. Otherwise pinging stops and the chat says why.
//   - A message you send cancels a ping on its way (yours refreshes the cache anyway).

import { HOUR_MS } from '../shared/context'
import {
  COLD_NOTE_MIN_TOKENS,
  KEEP_WARM_WINDOW_MS,
  PING_SAFETY_MS,
  nextPingAt,
  pingCost,
  pingVerdict,
  type KeepWarmState,
  type LastPing,
  type PingUsage
} from '../shared/cacheWarmth'

// What the transcript says about the conversation's cache (pings not included).
export interface WarmContext {
  sessionId: string
  model: string
  lastAt: number // when its latest real request was sent (ms)
  ttl: number
  compacted: boolean
  used: number // tokens the next request re-reads
}

export interface KeepWarmDeps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(timer: unknown): void
  enabled(projectId: string): boolean
  chat(projectId: string): { open: boolean; busy: boolean; held: boolean }
  context(projectId: string): Promise<WarmContext | null>
  ping(projectId: string, ctx: WarmContext, signal: AbortSignal): Promise<{ model: string; usage: PingUsage }>
  // A finished ping (good or not): today's total, the usage ledger.
  record(projectId: string, ping: LastPing, model: string): void
  // A plain notice in the project's chat.
  say(projectId: string, text: string): void
  changed?(projectId: string): void
}

export interface WarmWindow {
  state: KeepWarmState
  why?: string
  sessionId?: string
  model?: string
  ttl: number
  warmAt: number // the cache was last touched (a real request, or a good ping) at
  lastRealAt: number // your last real activity
  nextAt?: number
  pings: number
  lastPing?: LastPing
  // Stopped by a bad or failed ping: no more pings in this conversation until
  // the setting is switched off and on again (a mismatch would repeat each time).
  blocked?: string // the session id it's blocked for
  timer?: unknown
  abort?: AbortController
}

export const STOP_WORDS = {
  wrote: 'the last ping didn’t reuse the saved context, so more pings would cost more than they save',
  noRead: 'the last ping read nothing from the saved context, so it wasn’t keeping it warm',
  error: 'a ping failed',
  closed: 'the chat was closed',
  held: 'work is paused or near the usage limit',
  sleep: 'the computer went to sleep',
  quit: 'Evani.App closed',
  cold: 'the saved context had already expired',
  shortTtl: 'this chat’s saved context only lasts 5 minutes',
  small: 'this chat is still short, so re-reading it costs little'
}

export function createKeepWarm(d: KeepWarmDeps) {
  const windows = new Map<string, WarmWindow>()
  const changed = (projectId: string) => d.changed?.(projectId)

  const windowOf = (projectId: string): WarmWindow => {
    let w = windows.get(projectId)
    if (!w) {
      w = { state: d.enabled(projectId) ? 'waiting' : 'off', ttl: 0, warmAt: 0, lastRealAt: 0, pings: 0 }
      windows.set(projectId, w)
    }
    return w
  }

  function clear(w: WarmWindow): void {
    if (w.timer !== undefined) d.clearTimer(w.timer)
    w.timer = undefined
    w.nextAt = undefined
  }

  function settle(projectId: string, state: KeepWarmState, why?: string): void {
    const w = windowOf(projectId)
    clear(w)
    w.abort?.abort()
    w.abort = undefined
    w.state = state
    w.why = why
    changed(projectId)
  }

  function schedule(projectId: string, w: WarmWindow): void {
    clear(w)
    const at = nextPingAt(w)
    if (at === null) {
      w.state = 'done'
      w.why = undefined
      changed(projectId)
      return
    }
    w.state = 'armed'
    w.why = undefined
    w.nextAt = at
    w.timer = d.setTimer(() => void fire(projectId), Math.max(0, at - d.now()))
    changed(projectId)
  }

  // Start (or restart) the window from what the transcript says.
  // `lastRealAt`: your last real activity (the turn's end, or the last request).
  function arm(projectId: string, ctx: WarmContext | null, lastRealAt: number): void {
    const w = windowOf(projectId)
    clear(w)
    w.abort?.abort()
    w.abort = undefined
    if (!d.enabled(projectId)) return settle(projectId, 'off')
    if (ctx && w.blocked === ctx.sessionId) return // stays stopped, with its reason
    if (!ctx || !ctx.lastAt || ctx.compacted) return settle(projectId, 'waiting')
    if (ctx.ttl < HOUR_MS) return settle(projectId, 'waiting', STOP_WORDS.shortTtl)
    if (ctx.used < COLD_NOTE_MIN_TOKENS) return settle(projectId, 'waiting', STOP_WORDS.small)
    if (d.now() >= ctx.lastAt + ctx.ttl - PING_SAFETY_MS) return settle(projectId, 'waiting')
    if (w.sessionId !== ctx.sessionId) w.pings = 0
    w.sessionId = ctx.sessionId
    w.model = ctx.model
    w.ttl = ctx.ttl
    w.warmAt = ctx.lastAt
    w.lastRealAt = Math.max(lastRealAt, ctx.lastAt)
    schedule(projectId, w)
  }

  async function fire(projectId: string): Promise<void> {
    const w = windows.get(projectId)
    if (!w || w.state !== 'armed') return
    w.timer = undefined
    if (!d.enabled(projectId)) return settle(projectId, 'off')
    const chat = d.chat(projectId)
    if (!chat.open) return settle(projectId, 'stopped', STOP_WORDS.closed)
    if (chat.held) return settle(projectId, 'stopped', STOP_WORDS.held)
    // A turn is running: it refreshes the cache itself, and its end re-arms.
    if (chat.busy) return settle(projectId, 'waiting')
    const ctx = await d.context(projectId)
    if (windows.get(projectId) !== w || w.state !== 'armed') return // stopped meanwhile
    if (!ctx || ctx.sessionId !== w.sessionId || ctx.compacted) return settle(projectId, 'waiting')
    // A real request we didn't hear about (e.g. a worker's step through the orchestrator): start from it.
    if (ctx.lastAt > w.warmAt) {
      w.warmAt = ctx.lastAt
      w.lastRealAt = Math.max(w.lastRealAt, ctx.lastAt)
      return schedule(projectId, w)
    }
    const now = d.now()
    if (now > w.lastRealAt + KEEP_WARM_WINDOW_MS) return settle(projectId, 'done')
    // Never ping a cold cache (a timer that fired late, after sleep).
    if (now >= w.warmAt + w.ttl - PING_SAFETY_MS) return settle(projectId, 'waiting', STOP_WORDS.cold)

    const abort = new AbortController()
    w.abort = abort
    w.state = 'pinging'
    changed(projectId)
    let result: { model: string; usage: PingUsage }
    try {
      result = await d.ping(projectId, { ...ctx, model: w.model || ctx.model }, abort.signal)
    } catch (e) {
      if (abort.signal.aborted || w.abort !== abort) return // stopped, or you sent a message
      w.abort = undefined
      const why = `${STOP_WORDS.error}: ${(e as Error)?.message || String(e)}`.slice(0, 200)
      w.blocked = w.sessionId
      settle(projectId, 'stopped', why)
      d.say(projectId, `Stopped keeping this chat warm: ${why}.`)
      return
    }
    if (w.abort !== abort) return
    w.abort = undefined
    if (abort.signal.aborted) return
    const u = result.usage
    const verdict = pingVerdict(u)
    const ping: LastPing = { at: now, usd: pingCost(result.model, u), read: u.cacheRead, write: u.cacheWrite5m + u.cacheWrite1h, ok: verdict.ok }
    w.pings++
    w.lastPing = ping
    d.record(projectId, ping, result.model)
    if (!verdict.ok) {
      const why = verdict.why === 'wrote' ? STOP_WORDS.wrote : STOP_WORDS.noRead
      w.blocked = w.sessionId
      settle(projectId, 'stopped', why)
      d.say(projectId, `Stopped keeping this chat warm: ${why}.`)
      return
    }
    // The read refreshed the cache from when the ping was sent.
    w.warmAt = now
    schedule(projectId, w)
  }

  return {
    // A real turn ended: arm from what it wrote.
    async turnEnded(projectId: string): Promise<void> {
      if (!d.enabled(projectId)) return
      const at = d.now()
      const ctx = await d.context(projectId)
      arm(projectId, ctx, at)
    },
    // You sent a message: a ping on its way is no longer needed.
    messageSent(projectId: string): void {
      const w = windows.get(projectId)
      if (!w || (w.state === 'stopped' && w.blocked)) return
      if (w.state === 'pinging') {
        w.abort?.abort()
        w.abort = undefined
      }
      clear(w)
      w.state = d.enabled(projectId) ? 'waiting' : 'off'
      w.why = undefined
      changed(projectId)
    },
    // The setting changed. On: arm from the cache as it is now, if a real turn left it warm.
    async setEnabled(projectId: string, on: boolean): Promise<void> {
      if (!on) return settle(projectId, 'off')
      windowOf(projectId).blocked = undefined
      const ctx = await d.context(projectId)
      arm(projectId, ctx, ctx?.lastAt ?? 0)
    },
    stop(projectId: string, why?: string): void {
      if (!windows.has(projectId)) return
      settle(projectId, d.enabled(projectId) ? 'stopped' : 'off', why)
    },
    stopAll(why: string): void {
      for (const id of windows.keys()) settle(id, d.enabled(id) ? 'stopped' : 'off', why)
    },
    // When the cache was last refreshed by a good ping (0: never), for the cache clock.
    pingedAt(projectId: string, sessionId: string): number {
      const w = windows.get(projectId)
      return w && w.sessionId === sessionId && w.lastPing?.ok ? w.lastPing.at : 0
    },
    window(projectId: string): Readonly<WarmWindow> {
      return windowOf(projectId)
    }
  }
}

export type KeepWarm = ReturnType<typeof createKeepWarm>
