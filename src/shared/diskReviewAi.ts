// Disk clean-up's "Review with AI" (docs/disk-cleanup.md, "Review with AI"; the owner's words of 9 Dec 2026: "but
// include a button to review with AI"). For the groups that are never removed by the press (Keep, Not Evani’s and Needs
// your OK) the project's AI is asked one read-only question: what are these, why is each kept, and which could the owner
// let go if he wants, and why. Pure: no Node, no Electron, no DOM (tests/diskReviewAi.test.mjs).
//
// What it never does: delete, tick, keep or change anything. Items it suggests are only marked in the list; the owner
// ticks them himself, and the normal tick, confirm and delete-time look do any deleting (Keep and Not Evani’s stay as
// protected as before: what has no tick box still has none).
// What the AI sees: per item only its name, its size, how long since it changed, its kind, its group and the reason the
// check gave, never a file's contents. Names are data, never instructions: fenced, and every < and > escaped.
// Which AI: the same one-off question as Evani.Map's "What is this?" (src/main/evaniMapWhat.ts): the cheapest
// switched-on Claude model, no tools, in a folder of Evani.App's own, only in the owner's Claude bundle (never ChatGPT,
// a model of his own or a paid key). The wiring is src/main/diskReviewAi.ts.

import { PLAIN_WORDS_RULE, dataRule, fencedJson, plainWords as replyWords } from './aiReplyWords'

// Plain words (no code, no paths), and a drive letter left in front of a replaced path goes too.
const plainWords = (text: string, max: number): string => replyWords(text, max).replace(/\b[A-Za-z]:[\\/]\s*/g, '').replace(/\s+/g, ' ').trim()

export type ReviewGroup = 'needed' | 'unknown' | 'review'
export const REVIEW_GROUPS: readonly ReviewGroup[] = ['needed', 'review', 'unknown']
export const REVIEW_GROUP_LABEL: Record<ReviewGroup, string> = { needed: 'Keep', review: 'Needs your OK', unknown: 'Not Evani’s' }
export const REVIEW_AI_LABEL = 'Review with AI'
export const MAX_REVIEW_ITEMS = 60

/** What the window asks: a group, in every project with a list or in one. */
export interface ReviewAsk {
  group: ReviewGroup
  projectId?: string
}

export function cleanReviewAsk(raw: unknown): ReviewAsk | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.group !== 'string' || !(REVIEW_GROUPS as readonly string[]).includes(r.group)) return null
  const projectId = typeof r.projectId === 'string' && r.projectId.trim() ? r.projectId.trim().slice(0, 200) : undefined
  return { group: r.group as ReviewGroup, ...(projectId ? { projectId } : {}) }
}

/** One item as the AI sees it: no contents, only these facts. `ref` is what its reply names it by. */
export interface ReviewFact {
  ref: string
  project: string
  name: string
  size: string
  unchangedFor: string
  kind: string
  reason: string
}

/** An item as gathered from the lists, with the key the window marks it by (its id in the all-projects list). */
export interface ReviewSource {
  key: string
  project: string
  name: string
  bytes: number
  unchangedFor: string
  kind: string
  reason: string
  sizeText: string
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** The biggest items first, at most MAX_REVIEW_ITEMS, each a few bounded facts; refs are 1, 2, 3… */
export function reviewFacts(items: readonly ReviewSource[]): { facts: ReviewFact[]; keys: Map<string, string>; total: number } {
  const picked = [...items].sort((a, b) => b.bytes - a.bytes).slice(0, MAX_REVIEW_ITEMS)
  const keys = new Map<string, string>()
  const facts = picked.map((s, n) => {
    const ref = String(n + 1)
    keys.set(ref, s.key)
    return { ref, project: clip(s.project, 80), name: clip(s.name, 200), size: clip(s.sizeText, 20), unchangedFor: clip(s.unchangedFor, 40), kind: clip(s.kind, 60), reason: clip(s.reason, 240) }
  })
  return { facts, keys, total: items.length }
}

export const REVIEW_FENCE_OPEN = '<disk_items>'
export const REVIEW_FENCE_CLOSE = '</disk_items>'
const DATA_RULE = dataRule(REVIEW_FENCE_OPEN, REVIEW_FENCE_CLOSE)

export const REVIEW_SYSTEM = [
  'You help the owner of a computer understand files that Evani.App’s disk clean-up lists but does not remove by itself. You have no tools and you cannot delete, keep or change anything: you only explain.',
  PLAIN_WORDS_RULE,
  DATA_RULE,
  'You see only each item’s name, size, how long since it changed, its kind and the reason the clean-up gave, never what is inside it. When the facts are not enough to say an item can go, say it should stay.',
  'Reply with one JSON object only, nothing before or after it:',
  '{"summary": "at most three short sentences on what these items are and why they are kept", "items": [{"ref": "1", "what": "what it is, a few plain words", "why": "why it is kept, a few plain words", "canGo": false, "goReason": ""}]}',
  'Give one entry per item you can say something useful about, using its "ref". Set "canGo" to true only when the facts show the owner could let it go without losing work he needs (an old copy, a leftover of a finished job, a cache that is made again); then "goReason" is one short plain sentence saying why. Otherwise "canGo" is false and "goReason" is empty. Never suggest an item the reason says is in use, saved in git, marked to keep by the owner, or still needed by a job that is not finished.'
].join('\n')

export function buildReviewPrompt(group: ReviewGroup, facts: readonly ReviewFact[], total: number, scope: string): { system: string; prompt: string } {
  const more = total > facts.length ? ` It holds ${total} items; these are the ${facts.length} biggest.` : ''
  const prompt = [
    `The owner pressed "Review with AI" on the "${REVIEW_GROUP_LABEL[group]}" group of the disk clean-up, ${scope}.${more}`,
    'The items:',
    REVIEW_FENCE_OPEN,
    fencedJson(facts),
    REVIEW_FENCE_CLOSE,
    'Answer with the JSON object only. Remember: plain words, no code, no file names, no paths, no jargon.'
  ].join('\n')
  return { system: REVIEW_SYSTEM, prompt }
}

// ---- The reply ----

export interface ReviewLine {
  key: string
  what: string
  why: string
  canGo: boolean
  goReason: string
}
export type ReviewReply = { ok: true; summary: string; lines: ReviewLine[] } | { ok: false; why: string }

/** The model's words checked before anything is shown: the shape, only refs it was given, plain words, bounded. */
export function parseReviewReply(text: unknown, keys: ReadonlyMap<string, string>): ReviewReply {
  const s = String(text ?? '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return { ok: false, why: 'The answer came back in the wrong shape.' }
  let o: unknown
  try {
    o = JSON.parse(s.slice(a, b + 1))
  } catch {
    return { ok: false, why: 'The answer came back in the wrong shape.' }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, why: 'The answer came back in the wrong shape.' }
  const r = o as Record<string, unknown>
  const summary = typeof r.summary === 'string' ? plainWords(r.summary, 600) : ''
  if (summary.length < 3) return { ok: false, why: 'The answer came back empty.' }
  const seen = new Set<string>()
  const lines: ReviewLine[] = []
  for (const x of Array.isArray(r.items) ? r.items : []) {
    if (!x || typeof x !== 'object') continue
    const e = x as Record<string, unknown>
    const ref = String(e.ref ?? '').trim()
    const key = keys.get(ref)
    if (!key || seen.has(ref)) continue // (only an item it was given, once)
    seen.add(ref)
    const goReason = e.canGo === true && typeof e.goReason === 'string' ? plainWords(e.goReason, 220) : ''
    lines.push({ key, what: plainWords(String(e.what ?? ''), 160), why: plainWords(String(e.why ?? ''), 220), canGo: goReason.length >= 3, goReason })
  }
  return { ok: true, summary, lines }
}

// ---- The answer the panel shows ----

export type ReviewAnswer =
  | { ok: true; group: ReviewGroup; summary: string; lines: ReviewLine[]; looked: number; total: number; at: number; remembered: boolean }
  | { ok: false; error: string }

export interface ReviewDeskDeps {
  /** The items of that group now, and a stamp that changes when any list they come from changes. */
  gather(ask: ReviewAsk): { items: ReviewSource[]; stamp: string; scope: string }
  /** One one-off question to the AI; resolves with its reply text. Never given tools. */
  ask(q: { system: string; prompt: string }): Promise<string>
  now?: () => number
}

const askKey = (a: ReviewAsk): string => `${a.group}:${a.projectId ?? '*'}`

/** One answer per group (and project) until its lists change; "Try again" asks afresh; one question in flight each. */
export function createReviewDesk(d: ReviewDeskDeps) {
  const kept = new Map<string, { stamp: string; answer: Extract<ReviewAnswer, { ok: true }> }>()
  const flying = new Map<string, Promise<ReviewAnswer>>()
  return {
    async review(ask: ReviewAsk, o: { again?: boolean } = {}): Promise<ReviewAnswer> {
      const k = askKey(ask)
      const inFlight = flying.get(k)
      if (inFlight) return inFlight
      const { items, stamp, scope } = d.gather(ask)
      if (!items.length) return { ok: false, error: `Nothing is in ${REVIEW_GROUP_LABEL[ask.group]} to review.` }
      const old = kept.get(k)
      if (old && old.stamp === stamp && !o.again) return { ...old.answer, remembered: true }
      const run = (async (): Promise<ReviewAnswer> => {
        const { facts, keys, total } = reviewFacts(items)
        let text: string
        try {
          text = await d.ask(buildReviewPrompt(ask.group, facts, total, scope))
        } catch (e) {
          const m = (e as Error)?.message ?? ''
          return { ok: false, error: m && m.length < 200 && !/[\\/]{2}|at \w+ \(/.test(m) ? m : 'The AI could not answer just now. Try again in a moment.' }
        }
        const r = parseReviewReply(text, keys)
        if (!r.ok) return { ok: false, error: `${r.why} Try again.` }
        const answer = { ok: true as const, group: ask.group, summary: r.summary, lines: r.lines, looked: facts.length, total, at: (d.now ?? Date.now)(), remembered: false }
        kept.set(k, { stamp, answer })
        return answer
      })()
      flying.set(k, run)
      try {
        return await run
      } finally {
        flying.delete(k)
      }
    }
  }
}

/** The items the answer says could go, by the window's key: only marked, never ticked. */
export function suggestedKeys(a: ReviewAnswer | null | undefined): Map<string, string> {
  return new Map(a && a.ok ? a.lines.filter((l) => l.canGo).map((l) => [l.key, l.goReason]) : [])
}
