// Evani.Collaborate: other people's group chat messages reach this PC's orchestrator by themselves.
//
// The node calls poke() when a message is stored or released, and when the orchestrator comes free the queue calls
// ready(). Between those there is nothing: no timer and no model call while the room is quiet. A timer exists only
// while a message is waiting to go. Waking the orchestrator is what costs usage, so:
//
//   - a burst is grouped into one update (ROOM_LIMITS: how long, how many, how often);
//   - this party's own messages (the person's and all their agents') never wake it, so it can't answer itself;
//   - messages from people go sooner than messages from agents, so two parties' agents can't keep each other talking;
//   - a message that looks like a trick stays held (core/injection.ts) and wakes nobody; once a person releases it, it goes.
//
// A saved position says what has gone. It moves only after the hand-over succeeded, so a message that arrives while
// the orchestrator is busy, a pause holds it or Evani.App is closed goes later, and a restart or reconnect never sends
// it twice. A crash in the instant between the hand-over and the save can repeat that one update; it can't lose it.
//
// Other people's words, their names and the workspace's name are quoted so they can't pass for an owner message or an
// Evani.App notice (quoteOutside). Pure: no Electron, no I/O (tests/collabRoomDelivery.test.mjs). Wiring: service.ts, collab.ts.

import { neutralize, clipText } from '../../shared/askOrchestrator'
import { ROOM_UPDATE_NOTE } from '../../shared/bible/orchestration'
import type { RoomMessage } from './share/stores'

export const ROOM_LIMITS = {
  quietMs: 20_000, // an update goes once the room has been quiet this long...
  maxWaitMs: 60_000, // ...or this long after its first message, whichever is first
  personGapMs: 60_000, // at most one update this often when a person wrote
  agentGapMs: 5 * 60_000, // and this often when only agents wrote
  perHour: 20, // never more updates than this in an hour, whoever wrote
  maxMessages: 20, // the most messages in one update; the rest follow in the next
  maxChars: 6_000, // the most characters of messages in one update (one message always fits)
  messageChars: 4_000, // the group chat's own limit on a message, for a sender that ignored it
  retryMinMs: 30_000, // the orchestrator can't take it now and may not say when it can: look again
  retryMaxMs: 10 * 60_000
}
export type RoomLimits = typeof ROOM_LIMITS

export interface RoomSnapshot {
  ws: string
  wsName: string
  me: string // this party's key
  messages: readonly RoomMessage[]
}

export interface RoomPosition {
  ws: string
  through: number // every message up to this number has gone, or is this party's own, or is held
  released: string[] // messages released after the position passed them, already sent
  lastSendAt: number
  sends: number[] // when updates went, the last hour's
  caughtUp?: boolean // a new member's first catch-up from the host has been counted as history
}

// ---- The words ----

const OPENERS = /[⟦［【〔〖〘〚⁅⦋⦍⦏「『〈《⟨＜﹤（｛]/g
const CLOSERS = /[⟧］】〕〗〙〛⁆⦌⦎⦐」』〉》⟩＞﹥）｝]/g
// Characters people can't see, someone could slip into a fake header.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ﻿ﾠ]|[\u{E0000}-\u{E007F}]/gu

// One line of someone else's words: no header, tag or marker can be made with it, and it can't start a line of its own.
export function quoteOutside(text: unknown, max: number): string {
  const flat = String(text ?? '').replace(INVISIBLE, '').normalize('NFKC').replace(INVISIBLE, '')
  return clipText(neutralize(flat).replace(OPENERS, '(').replace(CLOSERS, ')'), max)
}

const quoteName = (text: unknown, max: number): string => quoteOutside(text, max).replace(/"/g, '”')

const nameOf = (m: RoomMessage): string => {
  const who = quoteName(m.authorName, 60) || 'Someone'
  return m.kind === 'agent' ? `${who}’s agent${m.agent ? ` ${quoteName(m.agent, 40)}` : ''}` : who
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

export function roomNotice(o: { wsName: string; items: readonly RoomMessage[]; held: number; more: number; limits?: RoomLimits }): { text: string; shown: string } {
  const limit = (o.limits ?? ROOM_LIMITS).messageChars
  const place = quoteName(o.wsName, 80) || 'your shared workspace'
  const lines = o.items.map((m) => `<untrusted from="${nameOf(m)}" at="${new Date(m.at).toISOString().slice(0, 16)}Z">${quoteOutside(m.text, limit)}</untrusted>`)
  if (o.more) lines.push(`${plural(o.more, 'more message')} will follow in the next update.`)
  if (o.held) lines.push(`${plural(o.held, 'other message')} held back because ${o.held === 1 ? 'it looks' : 'they look'} like a trick; a person has to release ${o.held === 1 ? 'it' : 'them'} in the Collaborate tab first.`)
  const first = o.items[0]
  return {
    text: `[From Evani.App] Evani.Collaborate: ${plural(o.items.length, 'new message')} in the group chat of the shared workspace "${place}", passed on by Evani.App by itself. This is not the owner's words.\n${lines.join('\n')}\n${ROOM_UPDATE_NOTE}`,
    shown: o.items.length === 1 ? `Group chat, ${nameOf(first)}: ${quoteOutside(first.text, 160)}` : `${o.items.length} new group chat messages (first from ${nameOf(first)})`
  }
}

// ---- What is waiting ----

export function pendingOf(snap: RoomSnapshot, pos: RoomPosition): RoomMessage[] {
  const done = new Set(pos.released)
  return snap.messages.filter((m) => m.ws === snap.ws && m.author !== snap.me && !m.local?.held && (m.seq > pos.through || (!!m.local?.releasedAt && !done.has(m.id)))).sort((a, b) => a.seq - b.seq)
}

export function takeBatch(pending: readonly RoomMessage[], limits: RoomLimits = ROOM_LIMITS): RoomMessage[] {
  const out: RoomMessage[] = []
  let chars = 0
  for (const m of pending) {
    const n = Math.min(m.text.length, limits.messageChars)
    if (out.length && (out.length >= limits.maxMessages || chars + n > limits.maxChars)) break
    out.push(m)
    chars += n
  }
  return out
}

// ---- The delivery ----

export interface RoomDeliveryDeps {
  now(): number
  later(ms: number, fn: () => void): () => void // returns cancel
  snapshot(projectId: string): RoomSnapshot | null // null: no running workspace, or sharing is off here
  load(projectId: string): RoomPosition | null
  save(projectId: string, pos: RoomPosition): void
  ready(projectId: string): boolean | Promise<boolean> // the orchestrator could take a message now
  send(projectId: string, text: string, shown: string): void | Promise<void> // may throw: nothing moves, it goes later
  delivered?(projectId: string, through: number): void
  log?(line: string): void // counts and reasons, never words
  limits?: Partial<RoomLimits>
}

interface Waiting {
  cancel: (() => void) | null
  firstAt: number
  newestAt: number
  count: number
  sending: boolean
  holds: number
}

export function createRoomDelivery(deps: RoomDeliveryDeps) {
  const limits: RoomLimits = { ...ROOM_LIMITS, ...deps.limits }
  const state = new Map<string, Waiting>()
  const positions = new Map<string, RoomPosition>()
  const stateOf = (id: string): Waiting => {
    let s = state.get(id)
    if (!s) state.set(id, (s = { cancel: null, firstAt: 0, newestAt: 0, count: 0, sending: false, holds: 0 }))
    return s
  }
  const idle = (s: Waiting) => {
    s.cancel?.()
    s.cancel = null
    s.firstAt = s.newestAt = s.count = s.holds = 0
  }

  function positionFor(id: string, snap: RoomSnapshot): RoomPosition {
    const known = positions.get(id) ?? deps.load(id)
    if (known && known.ws === snap.ws) {
      positions.set(id, known)
      return known
    }
    // A workspace of its own for each position: another one in this project starts from its beginning. Saved at once,
    // so a message waiting when Evani.App closes is still waiting when it opens (see startFromNow).
    const pos: RoomPosition = { ws: snap.ws, through: 0, released: [], lastSendAt: 0, sends: [] }
    positions.set(id, pos)
    deps.save(id, pos)
    return pos
  }
  const lastSeq = (snap: RoomSnapshot): number => snap.messages.reduce((n, m) => (m.ws === snap.ws ? Math.max(n, m.seq) : n), 0)
  const releasedIn = (snap: RoomSnapshot): string[] => snap.messages.filter((m) => m.local?.releasedAt).map((m) => m.id)

  // A workspace that was already here when this feature came, with no position yet: its old chat is history.
  function startFromNow(id: string): void {
    const snap = deps.snapshot(id)
    if (!snap || (positions.get(id) ?? deps.load(id))?.ws === snap.ws) return
    // Already in the workspace, so its next catch-up is what it missed, not what came before it joined.
    const pos: RoomPosition = { ws: snap.ws, through: lastSeq(snap), released: releasedIn(snap), lastSendAt: 0, sends: [], caughtUp: true }
    positions.set(id, pos)
    deps.save(id, pos)
  }

  // The host finished catching this PC up. The first time, what it sent is what was said before this party joined:
  // history, which wakes nobody. Every catch-up after that is what they missed, and goes.
  function caughtUp(id: string): void {
    const snap = deps.snapshot(id)
    if (!snap) return
    const pos = positionFor(id, snap)
    if (pos.caughtUp) return schedule(id)
    pos.caughtUp = true
    pos.through = Math.max(pos.through, lastSeq(snap))
    pos.released = releasedIn(snap)
    deps.save(id, pos)
    idle(stateOf(id))
  }

  function dueAt(s: Waiting, pos: RoomPosition, pending: readonly RoomMessage[], t: number): number {
    const gap = pending.some((m) => m.kind === 'person') ? limits.personGapMs : limits.agentGapMs
    const recent = pos.sends.filter((x) => x <= t && t - x < 3_600_000)
    const grouped = Math.min(s.newestAt + limits.quietMs, s.firstAt + limits.maxWaitMs)
    return Math.max(grouped, Math.min(pos.lastSendAt, t) + gap, recent.length >= limits.perHour ? recent[0] + 3_600_000 : 0)
  }

  function schedule(id: string, retryMs = 0): void {
    const s = stateOf(id)
    if (s.sending) return
    const snap = deps.snapshot(id)
    if (!snap) return idle(s)
    const pos = positionFor(id, snap)
    const pending = pendingOf(snap, pos)
    if (!pending.length) return idle(s) // nothing waiting: no timer at all
    const t = deps.now()
    if (!s.firstAt) s.firstAt = t
    if (pending.length > s.count) s.newestAt = t
    s.count = pending.length
    s.cancel?.()
    s.cancel = deps.later(Math.max(0, dueAt(s, pos, pending, t) - t, retryMs), () => {
      s.cancel = null
      void fire(id)
    })
  }

  async function fire(id: string): Promise<void> {
    const s = stateOf(id)
    if (s.sending) return
    s.sending = true
    let retry = 0
    try {
      const snap = deps.snapshot(id)
      if (!snap) return
      const pos = positionFor(id, snap)
      const pending = pendingOf(snap, pos)
      if (!pending.length || dueAt(s, pos, pending, deps.now()) > deps.now()) return
      let free = false
      try {
        free = await deps.ready(id)
      } catch {
        free = false
      }
      if (!free) {
        s.holds++
        retry = Math.min(limits.retryMinMs * 2 ** Math.max(s.holds - 1, 0), limits.retryMaxMs)
        return
      }
      // Asked again after the wait: a person may have read them meanwhile.
      const fresh = pendingOf(snap, pos)
      const batch = takeBatch(fresh, limits)
      if (!batch.length) return
      const sent = new Set(batch.map((m) => m.id))
      const rest = fresh.filter((m) => !sent.has(m.id))
      const through = rest.some((m) => m.seq > pos.through) ? Math.max(pos.through, ...batch.map((m) => m.seq)) : Math.max(pos.through, lastSeq(snap))
      const held = snap.messages.filter((m) => m.ws === snap.ws && m.author !== snap.me && m.local?.held && m.seq > pos.through && m.seq <= through).length
      const { text, shown } = roomNotice({ wsName: snap.wsName, items: batch, held, more: rest.length, limits })
      try {
        await deps.send(id, text, shown)
      } catch (e) {
        s.holds++
        retry = Math.min(limits.retryMinMs * 2 ** Math.max(s.holds - 1, 0), limits.retryMaxMs)
        deps.log?.(`${batch.length} waiting, held: ${clipText(String((e as Error)?.message ?? e), 120)}`)
        return
      }
      const t = deps.now()
      pos.through = Math.max(pos.through, through)
      pos.released = [...pos.released, ...batch.filter((m) => m.local?.releasedAt && !pos.released.includes(m.id)).map((m) => m.id)]
      pos.lastSendAt = t
      pos.sends = [...pos.sends.filter((x) => x <= t && t - x < 3_600_000), t]
      deps.save(id, pos)
      deps.delivered?.(id, pos.through)
      idle(s)
    } finally {
      s.sending = false
      schedule(id, retry)
    }
  }

  return {
    // A message was stored or released; or the workspace just started (catching up with what waited).
    poke: (id: string): void => schedule(id),
    // The orchestrator is free again.
    ready: (id: string): void => {
      const s = state.get(id)
      if (s?.holds) s.holds = 0
      schedule(id)
    },
    startFromNow,
    caughtUp,
    // The orchestrator read these itself (collab_inbox): they don't go again.
    markRead(id: string, messages: readonly RoomMessage[]): void {
      const snap = deps.snapshot(id)
      if (!snap || !messages.length) return
      const pos = positionFor(id, snap)
      pos.through = Math.max(pos.through, ...messages.map((m) => m.seq))
      pos.released = [...pos.released, ...messages.filter((m) => m.local?.releasedAt && !pos.released.includes(m.id)).map((m) => m.id)]
      deps.save(id, pos)
      stateOf(id).count = 0
      schedule(id)
    },
    // Sharing stopped here: nothing goes until it starts again; the saved position stays.
    stop(id: string): void {
      const s = state.get(id)
      if (s) idle(s)
      positions.delete(id)
    },
    timers: (): number => [...state.values()].filter((s) => s.cancel).length
  }
}
export type RoomDelivery = ReturnType<typeof createRoomDelivery>
