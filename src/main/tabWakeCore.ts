// A custom tab wakes one of its helpers (customTabs.ts wakeAgent): resume its conversation, or start a fresh helper.
//
// The 2026-11-09 Evani.Dev case (column 27, Evani.commons, 07:54 UTC): the tab woke the column author's own
// conversation, already at about 210k tokens. Its first step got Keep workers lean's "your memory is getting long"
// note, so it handed over after 29 s and the tab saw "ended its turn twice without posting round 12".
//
// So a wake of a helper whose memory is at or past the point where Evani.App starts asking workers to hand over
// (its model's nudge line, leanCore leanLines; NUDGE_TOKENS for a 200k or unknown window) never resumes that conversation: a fresh helper of the same kind starts instead
// (threadDirect.ts startFresh) with the tab's message, the old helper's notes (its latest handoff note or
// report) and its task's root brief (src/shared/rootBrief.ts). Its Threads run is handed back as `carriedBy`, so
// the tab maps its helper id to the new run (tabAbilitiesCore.ts) and its own logic sees the same helper, woken.
// Below that point, and when the size is unknown, the conversation is resumed exactly as before; a resume that
// can't reach the old conversation is carried on by a fresh helper too (the earlier rule).
// Pure: tests/tabWakeFresh.test.mjs.

import type { ContextInfo } from '../shared/context'
import { NUDGE_TOKENS, leanLines } from './leanCore'
import { DeliveryRefused, DeliveryUnconfirmed } from './threadReceiptCore'

/** A woken helper (200k-window or unknown model) whose memory is at least this long gets a fresh helper instead of its own conversation. */
export const TAB_WAKE_FRESH_TOKENS = NUDGE_TOKENS

/** Its memory now, as Keep workers lean reads it: after a compaction, what is left. Null: not known. */
export const memoryTokens = (info: ContextInfo | null | undefined): number | null => (info ? (info.compacted?.post ?? info.used) : null)

/** Its memory and the line for its model: a 1M-window helper is woken in its own conversation until its own nudge line. */
export const memoryOf = (info: ContextInfo | null | undefined): Memory => ({ tokens: memoryTokens(info), freshAt: leanLines(info?.model).nudge })
export interface Memory {
  tokens: number | null
  freshAt?: number
}

// Read in the fresh helper's first message: "…its conversation couldn't be picked back up (<this>), so Evani.App started you".
export const fullMemoryWhy = (tokens: number): string => `its memory was already nearly full, about ${Math.round(tokens / 1000)}k tokens`
export const HANDED_OVER_WHY = 'it had handed over because its memory was full'
// Not woken yet: its old session is still closing after its hand-over, so neither its conversation nor a fresh helper can
// take the message this moment. A wait (busy), never "woken" with nothing running (2026-12-07, column 150).
export const STILL_CLOSING = 'Its previous session is still closing after its hand-over; a fresh helper starts as soon as it has closed. Try again in a moment.'

export type WakeResult = { ok: true; carriedBy?: string } | { ok: false; error: string; busy?: boolean }
type Delivered = { state: string } | null | undefined
type Fresh = { agentId: string; started: boolean } | null

export interface TabWakeDeps {
  /** The helper's memory now (null: unknown, e.g. its conversation wasn't found), with its model's line when known (memoryOf). */
  tokens(agentId: string): Promise<number | null | Memory>
  /** Delivers the tab's message into a helper's own conversation (threadDirect.ts deliverDirectThread). */
  deliver(agentId: string): Promise<Delivered>
  /** A fresh helper of the same kind carries the old one on with the tab's message (threadDirect.ts startFresh). */
  startFresh(agentId: string, why: string): Promise<Fresh>
  /** It handed over at full memory (its run's handedOver, its memory not otherwise known): a fresh helper, never its own conversation. */
  handedOver?(agentId: string): boolean
  threshold?: number
}

const carried = (agentId: string, by: string): WakeResult => (by === agentId ? { ok: true } : { ok: true, carriedBy: by })

export async function wakeTabHelper(agentId: string, deps: TabWakeDeps): Promise<WakeResult> {
  let target = agentId
  const got = await deps.tokens(agentId).catch(() => null)
  const memory: Memory = typeof got === 'number' || got === null ? { tokens: got } : got
  const tokens = memory.tokens
  const full = tokens !== null && tokens >= (deps.threshold ?? memory.freshAt ?? TAB_WAKE_FRESH_TOKENS)
  let handed = false
  try { handed = !full && !!deps.handedOver?.(agentId) } catch { handed = false }
  if (full || handed) {
    let fresh: Fresh = null
    try {
      fresh = await deps.startFresh(agentId, full ? fullMemoryWhy(tokens!) : HANDED_OVER_WHY)
    } catch (e) {
      if (e instanceof DeliveryUnconfirmed) return { ok: false, error: e.message }
      if (!(e instanceof DeliveryRefused)) throw e
      // It handed over: its own conversation is never the way on, so the reason the fresh helper couldn't start is the answer.
      if (handed) return { ok: false, error: String((e as Error)?.message ?? e) }
      // A fresh helper couldn't start (paused, pictures, a start problem): the message goes the usual way below.
    }
    if (fresh?.started) return carried(agentId, fresh.agentId)
    // It handed over and its session is still closing: wait for it (busy), never its full conversation.
    if (handed && fresh && fresh.agentId === agentId) return { ok: false, busy: true, error: STILL_CLOSING }
    // Not started: the old helper is still working (the message waits for it, as before), or a helper already carrying
    // it on is going (the message goes to that one). Null: no fresh route for this helper (a paid cloud model).
    if (fresh) target = fresh.agentId
  }
  let r: Delivered
  try {
    r = await deps.deliver(target)
  } catch (e) {
    if (e instanceof DeliveryUnconfirmed) return { ok: false, error: e.message }
    // Only the adapter can confirm the conversation was missing before
    // launch. A timeout or storage error cannot authorize a second start.
    if (!(e instanceof DeliveryRefused) || !e.missing) throw e
    const fresh = await deps.startFresh(target, e.message)
    if (!fresh) throw e
    // Nothing started: its old session is still closing (startFresh handed back the same helper). A wait, never "woken".
    if (!fresh.started && fresh.agentId === target) return { ok: false, busy: true, error: STILL_CLOSING }
    return carried(agentId, fresh.agentId)
  }
  if (!r) return { ok: false, error: 'That helper isn’t in Threads any more.' }
  if (r.state === 'queued') return { ok: false, busy: true, error: 'It is still working.' }
  return carried(agentId, target)
}
