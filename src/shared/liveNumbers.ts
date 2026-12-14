// Evani.Live Stream: the live numbers on a banner (docs/concepts/evani-live-stream-experience.md,
// theme 2; the mock-up's Live numbers screen). "Pick a number, don't write one":
//
//   - each number slot of the banner (a binding of a number source) lists what it can show, grouped
//     by where it comes from: YouTube, Evani, Shop, Your own. A fix sits under the source it belongs
//     to ("Connect YouTube" under YouTube), never under another group;
//   - the owner's pick, its look (12,345 or 12.3K) and the words shown when there's no number are
//     kept per template in the studio's settings, and applied to the template before it is drawn
//     (withSlotChoices): the same picture on the stream, the preview and every step;
//   - every number is honest: Live, Late, Coming soon, Not connected, Hidden, Off or Yours, with one
//     sentence; nothing is ever made up (a shop that can't be connected shows its fallback).
// Pure: no Electron, no React (tests/liveGoLive.test.mjs).

import { BANNER_SOURCES, fieldOf, type BannerBinding, type BannerTemplate, type BannerValue, type BindingFormat } from './liveBanner'
import type { LiveNumberGroupView, LiveNumberSlotView } from './liveStream'

export type NumberTag = 'Live' | 'Late' | 'Coming soon' | 'Not connected' | 'Hidden' | 'Off' | 'Yours'
export type NumberTone = 'ok' | 'warn' | 'off' | 'bad'
export const TAG_TONE: Record<NumberTag, NumberTone> = { Live: 'ok', Yours: 'ok', Late: 'warn', 'Coming soon': 'off', Off: 'off', Hidden: 'off', 'Not connected': 'bad' }

// What a number slot can show, by group, in this order.
export const NUMBER_GROUPS: readonly { group: 'YouTube' | 'Evani' | 'Shop' | 'Your own'; keys: readonly string[] }[] = [
  { group: 'YouTube', keys: ['youtube.liveViewers', 'youtube.subscribers'] },
  { group: 'Evani', keys: ['evani.liveNow', 'evani.last24h', 'evani.last7d', 'evani.people30d', 'evani.trialStarts30d', 'evani.activeTrials'] },
  { group: 'Shop', keys: ['shop.salesToday'] },
  { group: 'Your own', keys: ['own.number', 'own.goal'] }
]
export const NUMBER_KEYS: readonly string[] = NUMBER_GROUPS.flatMap((g) => g.keys)

// "youtube.subscribers" -> its source and field.
export function fieldOfKey(key: string): { source: string; field: string; label: string; kind: 'number' | 'text'; optIn?: 'subscribers' | 'viewers' } | null {
  for (const [source, s] of Object.entries(BANNER_SOURCES)) for (const [field, f] of Object.entries(s.fields)) if (f.key === key) return { source, field, label: f.label, kind: f.kind, ...(f.optIn ? { optIn: f.optIn } : {}) }
  return null
}

export interface SlotChoice {
  key: string // a NUMBER_KEYS key
  format?: 'number' | 'compact'
  fallback?: string
}
export type SlotChoices = Record<string, SlotChoice> // by binding name

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

export function cleanSlotChoices(raw: unknown): SlotChoices {
  const out: SlotChoices = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [name, v] of Object.entries(raw as Record<string, unknown>).slice(0, 24)) {
    if (!NAME_RE.test(name) || !v || typeof v !== 'object') continue
    const c = v as Record<string, unknown>
    if (typeof c.key !== 'string' || !NUMBER_KEYS.includes(c.key)) continue
    out[name] = {
      key: c.key,
      ...(c.format === 'number' || c.format === 'compact' ? { format: c.format } : {}),
      ...(typeof c.fallback === 'string' ? { fallback: c.fallback.replace(/[\u0000-\u001f\u007f<>{}]+/g, '').slice(0, 20) } : {})
    }
  }
  return out
}

// Bindings that show a number (or the goal): the banner's number slots, in the template's order.
export function numberBindings(t: BannerTemplate): [string, BannerBinding][] {
  return Object.entries(t.bindings ?? {}).filter(([, b]) => {
    const f = fieldOf(b)
    return !!f && NUMBER_KEYS.includes(f.key)
  })
}

// The template as drawn: the owner's picks put into its bindings.
// The few words under a number on the banner ("watching now"), so a caption never contradicts what
// the slot shows: a goal carries its own label in its words, so it has none.
export function captionOf(key: string, own?: OwnNumbers): string {
  const C: Record<string, string> = {
    'youtube.liveViewers': 'watching now',
    'youtube.subscribers': 'subscribers',
    'evani.liveNow': 'live right now',
    'evani.last24h': 'used today',
    'evani.last7d': 'used this week',
    'evani.people30d': 'people this month',
    'evani.trialStarts30d': 'trials started',
    'evani.activeTrials': 'active trials',
    'shop.salesToday': 'sales today',
    'own.goal': ''
  }
  if (key === 'own.number') return (own?.number.label || 'my number').slice(0, 24)
  return C[key] ?? ''
}

// The template as drawn: the owner's picks put into its bindings. A slot "x" whose template has a
// static binding "xLabel" (its caption) gets the caption of what it now shows.
export function withSlotChoices(t: BannerTemplate, choices: SlotChoices | undefined, own?: OwnNumbers): BannerTemplate {
  if (!choices || !Object.keys(choices).length) return t
  const bindings = { ...(t.bindings ?? {}) }
  let changed = false
  for (const [name, c] of Object.entries(choices)) {
    const b = bindings[name]
    const f = fieldOfKey(c.key)
    if (!b || !f || !numberBindings(t).some(([n]) => n === name)) continue
    const next: BannerBinding = { ...b, source: f.source as BannerBinding['source'], field: f.field }
    if (f.kind === 'number' && c.format) next.format = c.format as BindingFormat
    else if (f.kind === 'text') next.format = 'text'
    if (c.fallback !== undefined) next.fallback = c.fallback
    bindings[name] = next
    const label = bindings[`${name}Label`]
    if (label?.source === 'static') bindings[`${name}Label`] = { ...label, value: captionOf(c.key, own) }
    changed = true
  }
  return changed ? { ...t, bindings } : t
}

// ---- The owner's own numbers ----

export interface OwnNumbers {
  number: { value: number; label: string }
  goal: { value: number; target: number; label: string }
}
export const DEFAULT_OWN: OwnNumbers = { number: { value: 0, label: '' }, goal: { value: 0, target: 100, label: 'Goal' } }

const num = (v: unknown, min: number, max: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : d)
const words = (v: unknown, max: number, d: string) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>{}]+/g, ' ').trim().slice(0, max) : d)

export function cleanOwnNumbers(raw: unknown, base: OwnNumbers = DEFAULT_OWN): OwnNumbers {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {}
  const n = r.number && typeof r.number === 'object' ? r.number : {}
  const g = r.goal && typeof r.goal === 'object' ? r.goal : {}
  return {
    number: { value: num(n.value, -1e9, 1e9, base.number.value), label: words(n.label, 24, base.number.label) },
    goal: { value: num(g.value, 0, 1e9, base.goal.value), target: num(g.target, 1, 1e9, base.goal.target), label: words(g.label, 24, base.goal.label) || 'Goal' }
  }
}

const N = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0 })
// "Goal: 42 / 100": the owner's own label, never "sales".
export const goalWords = (g: OwnNumbers['goal']): string => `${g.label || 'Goal'}: ${N.format(g.value)} / ${N.format(g.target)}`

// The owner's numbers as data values (always fresh: they are the owner's own).
export function ownValues(o: OwnNumbers, now: number): Record<string, BannerValue> {
  return {
    'own.number': { value: o.number.value, state: 'fresh', at: now },
    'own.goal': { value: goalWords(o.goal), state: 'fresh', at: now },
    'shop.salesToday': { value: null, state: 'unavailable', at: null, why: 'Not connected: no shop can be connected yet.' }
  }
}

// ---- Honest states ----

export interface NumberContext {
  optIn: { subscribers: boolean; viewers: boolean }
  live: boolean
  youtubeConnected: boolean // signed in, or a Google API key (reads numbers)
  now: number
}

export function agoWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${Math.max(1, s)} s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min`
  return `${Math.round(m / 60)} h`
}

export function numberState(key: string, v: BannerValue | undefined, c: NumberContext): { tag: NumberTag; say: string; fix?: { label: string; action: 'youtube' | 'tick' } } {
  const f = fieldOfKey(key)
  if (key.startsWith('own.')) return { tag: 'Yours', say: 'Yours: change it any time, here or with +1.' }
  if (key.startsWith('shop.')) return { tag: 'Not connected', say: 'Not connected: no shop can be connected yet, so the banner shows the fallback.' }
  if (f?.optIn && !c.optIn[f.optIn]) return { tag: 'Off', say: 'Off: tick to show on stream.', fix: { label: 'Show it on the stream', action: 'tick' } }
  if (key.startsWith('youtube.') && !c.youtubeConnected) return { tag: 'Not connected', say: 'Not connected: connect YouTube.', fix: { label: 'Connect YouTube', action: 'youtube' } }
  if (key === 'youtube.liveViewers' && !c.live) return { tag: 'Coming soon', say: 'Coming soon: shows once you’re live.' }
  if (v && /hidden/i.test(v.why ?? '')) return { tag: 'Hidden', say: 'Hidden by YouTube: the channel hides it.' }
  if (!v || v.state === 'unavailable') {
    if (key.startsWith('youtube.') && v?.why && /sign|key|connect/i.test(v.why)) return { tag: 'Not connected', say: 'Not connected: connect YouTube.', fix: { label: 'Connect YouTube', action: 'youtube' } }
    if (!v || !v.why) return { tag: 'Coming soon', say: 'Coming soon: it shows after the next check (every 5 minutes).' }
    return { tag: 'Not connected', say: `Not connected: ${v.why.replace(/\.$/, '')}.` }
  }
  const where = key.startsWith('youtube.') ? 'YouTube' : key.startsWith('evani.') ? 'Evani Center' : 'It'
  if (v.state === 'stale') return { tag: 'Late', say: `Last updated ${v.at ? agoWords(c.now - v.at) : 'a while'} ago (${where} didn’t answer, trying again).` }
  return { tag: 'Live', say: v.at ? `Live · updated ${agoWords(c.now - v.at)} ago` : 'Live · updated just now' }
}

// ---- The Live numbers step's view (main's sceneViewOf, and the visual check) ----

const ORDINAL = ['First number', 'Second number', 'Third number', 'Fourth number', 'Fifth number', 'Sixth number']

export function numberSlotsView(t: BannerTemplate, values: Record<string, BannerValue | undefined>, texts: Record<string, string>, c: NumberContext): LiveNumberSlotView[] {
  let n = 0
  return numberBindings(t).map(([name, b]) => {
    const f = fieldOf(b)!
    const st = numberState(f.key, values[f.key], c)
    const group = NUMBER_GROUPS.find((g) => g.keys.includes(f.key))?.group ?? ''
    return {
      name,
      label: f.key === 'own.goal' ? 'Goal' : (ORDINAL[n++] ?? `Number ${n}`),
      key: f.key,
      shows: f.label,
      group,
      words: texts[name] ?? '',
      tag: st.tag,
      tone: TAG_TONE[st.tag],
      say: st.say,
      ...(st.fix ? { fix: st.fix } : {}),
      format: b.format ?? (f.kind === 'number' ? 'number' : 'text'),
      fallback: b.fallback ?? ''
    }
  })
}

export function numberSourcesView(values: Record<string, BannerValue | undefined>, c: NumberContext): LiveNumberGroupView[] {
  return NUMBER_GROUPS.map((g) => ({
    group: g.group,
    items: g.keys.map((key) => {
      const f = fieldOfKey(key)!
      const st = numberState(key, values[key], c)
      return {
        key,
        label: f.label,
        tag: st.tag,
        tone: TAG_TONE[st.tag],
        say: st.say,
        ...(st.fix ? { fix: st.fix } : {}),
        ...(key === 'shop.salesToday' ? { disabled: true, note: 'Shop connections aren’t available yet. Nothing is made up: the banner never shows sales until a shop is connected.' } : {}),
        ...(key === 'youtube.subscribers' ? { note: 'YouTube rounds this to 3 figures.' } : {})
      }
    })
  }))
}
