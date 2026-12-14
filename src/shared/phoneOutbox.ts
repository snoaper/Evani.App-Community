// Stage 5 S7 (PHONE-012, TOOLS-104): a card answer tapped while the phone can't reach the PC is kept and sent by itself
// when the PC is reachable again, with no second tap: "Waiting for your PC: your answer will be sent." The PC's first
// answer still wins (askUserCore.answer): an answer that arrives after the card was answered elsewhere changes nothing,
// and the card then shows where it was chosen. Kept on the phone (its own storage, so a reload or the app going to sleep
// keeps it) for a day at most; nothing secret is in it (a card's id, its project's id and the answer the owner tapped).
// Used by the phone's window.api (src/renderer/src/remote/remoteApi.ts) with the switch jobs.phone on. Pure: no DOM.
// Tests: tests/jobPhone.test.mjs.

import { PHONE_OFFLINE_LINE, phoneAnswerError } from './remoteCards'

export const OUTBOX_LINE = 'Waiting for your PC: your answer will be sent.'
export const OUTBOX_KEY = 'evani.remote.outbox'
export const OUTBOX_KEEP_MS = 24 * 60 * 60_000
export const OUTBOX_MAX = 50
// The card answers that wait for the PC (the phone's taps on a card's own buttons).
export const OUTBOX_METHODS = ['asks.answer', 'asks.check', 'asks.dismiss'] as const
export type OutboxMethod = (typeof OUTBOX_METHODS)[number]

export interface OutboxEntry {
  card: string // the card's id: one waiting answer per card
  method: OutboxMethod
  args: unknown[] // [projectId, cardId, answer?]
  at: number
  what: string // what was tapped, in plain words, for the card ("Publish", "Looks good", "Dismissed")
}
export interface OutboxMark {
  at: number
  what: string
}

const valid = (e: unknown): e is OutboxEntry => {
  const x = e as Partial<OutboxEntry> | null
  return !!x && typeof x.card === 'string' && (OUTBOX_METHODS as readonly string[]).includes(String(x.method)) && Array.isArray(x.args) && typeof x.at === 'number' && typeof x.what === 'string'
}

// Can't reach the PC (kept), already answered (done: the first answer won), or the PC's own refusal (dropped, said).
export type SendResult = { kind: 'sent'; value: unknown } | { kind: 'kept' } | { kind: 'already' } | { kind: 'refused'; text: string }
export function classifySend(error: unknown): SendResult {
  const msg = (error as { message?: unknown } | null)?.message
  const r = phoneAnswerError(typeof msg === 'string' ? msg : '')
  if (r.already) return { kind: 'already' }
  if (r.text === PHONE_OFFLINE_LINE) return { kind: 'kept' }
  return { kind: 'refused', text: r.text }
}

export interface OutboxDeps {
  load: () => string | null
  save: (text: string | null) => void
  now: () => number
}

export function createOutbox(deps: OutboxDeps) {
  let entries: OutboxEntry[] = (() => {
    try {
      const raw = JSON.parse(deps.load() ?? '[]')
      return (Array.isArray(raw) ? raw : []).filter(valid)
    } catch {
      return []
    }
  })()
  const persist = () => deps.save(entries.length ? JSON.stringify(entries) : null)
  const fresh = () => {
    const cut = deps.now() - OUTBOX_KEEP_MS
    const kept = entries.filter((e) => e.at >= cut)
    if (kept.length !== entries.length) {
      entries = kept
      persist()
    }
    return entries
  }
  let flushing: Promise<{ sent: string[]; kept: string[]; already: string[]; refused: { card: string; text: string }[] }> | null = null
  return {
    /** Keep an answer for the PC. False when this card already has one waiting (never a second tap) or the box is full. */
    add(e: Omit<OutboxEntry, 'at'>): boolean {
      fresh()
      if (entries.some((x) => x.card === e.card) || entries.length >= OUTBOX_MAX) return false
      entries.push({ ...e, at: deps.now() })
      persist()
      return true
    },
    has: (card: string): boolean => fresh().some((e) => e.card === card),
    entries: (): OutboxEntry[] => [...fresh()],
    /** The cards of a list, each with its waiting answer marked (the card shows OUTBOX_LINE and no buttons). */
    mark<T extends { id?: unknown }>(list: readonly T[]): (T & { outbox?: OutboxMark })[] {
      const waiting = new Map(fresh().map((e) => [e.card, e]))
      return list.map((r) => {
        const e = typeof r.id === 'string' ? waiting.get(r.id) : undefined
        return e ? { ...r, outbox: { at: e.at, what: e.what } } : r
      })
    },
    /** Send every waiting answer, oldest first, one at a time (one flush at a time). */
    flush(call: (method: OutboxMethod, args: unknown[]) => Promise<unknown>, onSent?: (value: unknown) => void) {
      if (flushing) return flushing
      flushing = (async () => {
        const out = { sent: [] as string[], kept: [] as string[], already: [] as string[], refused: [] as { card: string; text: string }[] }
        for (const e of [...fresh()]) {
          let r: SendResult
          try {
            r = { kind: 'sent', value: await call(e.method, e.args) }
          } catch (err) {
            r = classifySend(err)
          }
          if (r.kind === 'kept') {
            out.kept.push(e.card)
            break // still out of reach: the rest wait too, in order
          }
          entries = entries.filter((x) => x !== e)
          persist()
          if (r.kind === 'sent') {
            out.sent.push(e.card)
            onSent?.(r.value)
          } else if (r.kind === 'already') out.already.push(e.card)
          else out.refused.push({ card: e.card, text: r.text })
        }
        for (const e of fresh()) if (!out.kept.includes(e.card) && !out.sent.includes(e.card)) out.kept.push(e.card)
        return out
      })().finally(() => {
        flushing = null
      })
      return flushing
    },
    clear(): void {
      entries = []
      persist()
    }
  }
}
export type Outbox = ReturnType<typeof createOutbox>

// What was tapped, in plain words, for the waiting card.
export function tappedWords(method: OutboxMethod, answer: unknown, options?: readonly string[]): string {
  const a = (answer ?? {}) as { option?: unknown; options?: unknown; text?: unknown; verdict?: unknown }
  if (method === 'asks.dismiss') return 'Dismiss'
  if (method === 'asks.check') return a.verdict === 'changes' ? 'Needs changes' : 'Looks good'
  if (typeof a.option === 'number' && options?.[a.option]) return options[a.option]
  if (Array.isArray(a.options) && a.options.length) return a.options.map((i) => (typeof i === 'number' ? options?.[i] : undefined)).filter(Boolean).join(', ') || 'Your choices'
  if (typeof a.text === 'string' && a.text.trim()) return 'Your words'
  return 'Your answer'
}

