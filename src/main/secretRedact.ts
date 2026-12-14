// Masking key-vault secrets wherever Evani.App shows or shares what agents
// wrote: the chat, the transcript viewer, Threads, notifications, X drafts,
// handoff notes and logs. Any exact vault value of 8+ characters becomes
// "••••" and its last four (src/shared/keyVault.ts maskOf).
//
// One Aho-Corasick automaton over every value (and its JSON-escaped form, as it
// appears in tool inputs and raw transcripts), so a text is scanned once however
// many keys there are. Overlapping matches are merged into one mask. Nothing
// is scanned while the vault is empty.
//
// keyVault.ts calls setRedactionSecrets whenever the vault changes. No Electron
// here: tests and every module can import it.

import { maskOf } from '../shared/keyVault'
import { track } from './lagWatchCore'

export const MIN_SECRET_LENGTH = 8
const MAX_SCAN_CHARS = 8 * 1024 * 1024 // bigger strings (pictures as data) are left alone
const CLEAN_MIN = 32 // shorter strings are scanned each time (cheap, and too many to remember)
const CLEAN_BUDGET = 16 * 1024 * 1024 // characters of clean strings remembered per redactor

export interface SecretPattern {
  value: string
  mask?: string // defaults to maskOf(value)
}

interface Interval {
  start: number
  end: number
  mask: string
}

export interface Redactor {
  readonly size: number
  redact(text: string): string
  // While a reply is still being typed: also holds back an unfinished secret at
  // the very end (the next piece of text completes it, and it's masked then).
  redactStreaming(text: string): string
  has(text: string): boolean
}

// ---- The automaton ----

export function createRedactor(patterns: SecretPattern[]): Redactor {
  // Each node: children by UTF-16 code unit, failure link, depth, and the
  // longest pattern ending here (itself or through its failure chain).
  const next: Map<number, number>[] = [new Map()]
  const fail: number[] = [0]
  const depth: number[] = [0]
  const own: number[] = [0] // length of the pattern ending exactly here (0: none)
  const ownMask: string[] = ['']
  const best: number[] = [0]
  const bestMask: string[] = ['']

  const seen = new Set<string>()
  for (const p of patterns) {
    const value = p.value
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH || seen.has(value)) continue
    seen.add(value)
    const mask = p.mask ?? maskOf(value)
    let node = 0
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i)
      let child = next[node].get(c)
      if (child === undefined) {
        child = next.length
        next.push(new Map())
        fail.push(0)
        depth.push(depth[node] + 1)
        own.push(0)
        ownMask.push('')
        best.push(0)
        bestMask.push('')
        next[node].set(c, child)
      }
      node = child
    }
    own[node] = value.length
    ownMask[node] = mask
  }

  // Failure links, breadth first.
  const queue: number[] = []
  for (const child of next[0].values()) {
    fail[child] = 0
    queue.push(child)
  }
  for (let qi = 0; qi < queue.length; qi++) {
    const node = queue[qi]
    const f = fail[node]
    if (own[node]) {
      best[node] = own[node]
      bestMask[node] = ownMask[node]
    } else {
      best[node] = best[f]
      bestMask[node] = bestMask[f]
    }
    for (const [c, child] of next[node]) {
      let g = fail[node]
      while (g && !next[g].has(c)) g = fail[g]
      const target = next[g].get(c)
      fail[child] = target !== undefined && target !== child ? target : 0
      queue.push(child)
    }
  }

  // Characters some secret starts with: from the root, any other character
  // leaves the automaton where it is, so it is skipped without a lookup (most
  // text never gets past the root).
  const first = new Uint8Array(65536)
  for (const c of next[0].keys()) first[c] = 1

  const step = (node: number, c: number): number => {
    for (;;) {
      const child = next[node].get(c)
      if (child !== undefined) return child
      if (!node) return 0
      node = fail[node]
    }
  }

  // Every masked stretch (merged where secrets overlap), and how many characters
  // at the very end could still be the start of a secret.
  function scan(text: string): { intervals: Interval[]; pending: number } {
    const intervals: Interval[] = []
    let node = 0
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (!node && !first[c]) continue
      node = step(node, c)
      const len = best[node]
      if (!len) continue
      let start = i + 1 - len
      const end = i + 1
      let mask = bestMask[node]
      // Merge with earlier stretches this one overlaps (it ends last, so its mask wins).
      while (intervals.length && intervals[intervals.length - 1].end > start) {
        const last = intervals.pop()!
        if (last.start < start) start = last.start
      }
      intervals.push({ start, end, mask })
    }
    return { intervals, pending: depth[node] }
  }

  function apply(text: string, intervals: Interval[], cut: number): string {
    let out = ''
    let pos = 0
    for (const iv of intervals) {
      if (iv.start >= cut) break
      out += text.slice(pos, iv.start) + iv.mask
      pos = iv.end
    }
    if (pos < cut) out += text.slice(pos, cut)
    return out
  }

  const size = seen.size
  const skip = (text: string) => !size || typeof text !== 'string' || text.length < MIN_SECRET_LENGTH || text.length > MAX_SCAN_CHARS

  // Longer strings already found clean. The same texts (a thread's task, its
  // report, a transcript line) are sent to the window again and again; looking
  // one up is far cheaper than scanning it. Kept per redactor, so new secrets
  // start a fresh cache; emptied once it holds about CLEAN_BUDGET characters.
  const clean = new Set<string>()
  let cleanChars = 0
  const knownClean = (text: string) => text.length >= CLEAN_MIN && clean.has(text)
  const noteClean = (text: string) => {
    if (text.length < CLEAN_MIN) return
    if (cleanChars + text.length > CLEAN_BUDGET) {
      clean.clear()
      cleanChars = 0
    }
    clean.add(text)
    cleanChars += text.length
  }

  return {
    size,
    redact(text: string): string {
      if (skip(text) || knownClean(text)) return text
      const { intervals } = scan(text)
      if (!intervals.length) {
        noteClean(text)
        return text
      }
      return apply(text, intervals, text.length)
    },
    redactStreaming(text: string): string {
      if (!size || typeof text !== 'string' || text.length > MAX_SCAN_CHARS) return text
      const { intervals, pending } = scan(text)
      if (!intervals.length && !pending) return text
      return apply(text, intervals, text.length - pending)
    },
    has(text: string): boolean {
      if (skip(text) || knownClean(text)) return false
      let node = 0
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (!node && !first[c]) continue
        node = step(node, c)
        if (best[node]) return true
      }
      noteClean(text)
      return false
    }
  }
}

// ---- Walking structured data (IPC payloads) ----

// A copy of `value` with every string redacted; parts with nothing to mask are
// shared, not copied (and the same object comes back when nothing changed).
// Binary data, class instances and very deep nesting are left as they are. An
// object with `streaming: true` (a reply being typed) gets redactStreaming on its `text`.
export function redactWith<T>(r: Redactor, value: T): T {
  if (!r.size) return value
  const seen = new WeakSet<object>()
  const walk = (v: unknown, level: number): unknown => {
    if (typeof v === 'string') return v.length > 65536 && v.startsWith('data:') ? v : r.redact(v) // pictures as data: skipped
    if (!v || typeof v !== 'object' || level > 64) return v
    if (seen.has(v)) return v
    if (Array.isArray(v)) {
      seen.add(v)
      let out: unknown[] | null = null
      for (let i = 0; i < v.length; i++) {
        const x = walk(v[i], level + 1)
        if (x !== v[i]) {
          out ??= v.slice()
          out[i] = x
        }
      }
      return out ?? v
    }
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null) return v // Buffers, Dates, Maps...
    seen.add(v)
    const o = v as Record<string, unknown>
    let out: Record<string, unknown> | null = null
    const streaming = o.streaming === true
    for (const key of Object.keys(o)) {
      const x = streaming && key === 'text' && typeof o[key] === 'string' ? r.redactStreaming(o[key] as string) : walk(o[key], level + 1)
      if (x !== o[key]) {
        out ??= { ...o }
        out[key] = x
      }
    }
    return out ?? v
  }
  return walk(value, 0) as T
}

// ---- The vault's current secrets (set by keyVault.ts) ----

let current: Redactor = createRedactor([])
// Each source's secrets: the vault's, and the GitHub sign-in's (github.ts).
const sources = new Map<string, SecretPattern[]>()

// Counts each change, so a redactor built from these secrets elsewhere knows when to build again (moneyGuard.ts).
let generation = 0

export function setRedactionSecrets(patterns: SecretPattern[], source = 'vault'): void {
  sources.set(source, patterns)
  current = createRedactor([...sources.values()].flat())
  generation++
}

/** Every secret Evani.App masks now (the vault's, sign-ins', mail's ...), and its change count: CEO mode's key hiding in steps' results. */
export function redactionSecretsNow(): { generation: number; patterns: SecretPattern[] } {
  return { generation, patterns: [...sources.values()].flat() }
}

export function redactionActive(): boolean {
  return current.size > 0
}

export function redactSecrets(text: string): string {
  return current.redact(text)
}

export function redactDeep<T>(value: T): T {
  return current.size ? redactWith(current, value) : value
}

export function containsSecret(text: string): boolean {
  return current.has(text)
}

// ---- What reaches the window (index.ts) ----
// Everything main sends to the window is masked, except what you wrote and the
// window saves back whole (the app state with your settings and projects, your
// queued messages and schedules), file-change events and the vault's own
// messages (masked already). Of the window's requests, the ones whose answers
// show what agents wrote are masked: chats, transcripts, Threads, questions,
// diffs and the like; never the file editor's reads or settings, which would
// save the masks back over the real values.

const SEND_EXEMPT = /^(state:changed|files:changed|keys:|queue:update$|schedules:)/
const RESULT_CHANNELS =
  /^(chat:(open|restart)|webchat:(open|restart)|transcript:(open|entry|search|sessions|workers)|activity:get|context:threads|threads:reviews|ask:list|git:(diff|show|log)|usage:agents|nextsteps:get|update:(summary|summaryWork|installedSummary|readReport|workSummary)|xweb:view|x:(drafts|history)|pe:cards|studio:history|jobs:timeline|jobs:weekly)$/

export const redactsSend = (channel: string): boolean => !SEND_EXEMPT.test(channel)
export const redactsResult = (channel: string): boolean => RESULT_CHANNELS.test(channel)

const PROTECTED = Symbol.for('vibedeck.redactedSend')

// Mask everything this window is sent (once per window; the same object comes
// back as every IPC event's sender, so modules holding it are covered too).
export function protectWebContents(wc: { send: (channel: string, ...args: any[]) => void }): void {
  const target = wc as any
  if (!wc || target[PROTECTED]) return
  target[PROTECTED] = true
  const send = wc.send.bind(wc)
  // Labelled for the lag watch (lagWatchCore.ts): a slow send is named in the health log.
  target.send = (channel: string, ...args: unknown[]) => track(`send ${channel}`, () => send(channel, ...(redactsSend(channel) ? redactDeep(args) : args)))
}

// The forms a secret shows up in: as it is, and JSON-escaped (inside tool
// inputs and raw transcript lines), both masked the same way.
export function patternsFor(value: string): SecretPattern[] {
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return []
  const mask = maskOf(value)
  const out: SecretPattern[] = [{ value, mask }]
  const escaped = JSON.stringify(value).slice(1, -1)
  if (escaped !== value) out.push({ value: escaped, mask })
  return out
}
