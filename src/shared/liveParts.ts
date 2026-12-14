// Evani.Live Stream: the parts of a banner and who may change them (docs/concepts/evani-live-stream-experience.md,
// theme 4; the mock-up's Locks & AI screen). Three lock levels per part, set by the owner with one
// click (the Banner step's Parts card), kept per template in the studio's settings, else the
// template's own `lock`, else free:
//
//   - locked: nobody but the owner changes it (the logo, the layout);
//   - position: its words, number or colour may change; its place and size don't;
//   - free: the Evani.live AI may change it, show or hide it, and move it within the banner.
//
// Every AI change is a draft first (src/main/liveBannerAiCore.ts), and before it is drawn the draft
// goes through enforceLocks: a locked part comes back exactly as it was, a position-locked part
// keeps its place and size, a number keeps where it comes from (the AI can show or hide a number,
// never type one in or change its source), the brand palette stays, a free part may not newly
// cover a locked one; each refusal is one plain line the draft shows ("The logo is locked, so it
// stays as it was."). Pure: no Electron, no React (tests/liveParts.test.mjs).

import { PART_LOCKS, type BannerLayer, type BannerTemplate, type PartLock } from './liveBanner'

export type PartLocks = Record<string, PartLock> // the owner's choices for one template, by part key

export interface BannerPart {
  key: string // the layer's id, or "#<n>" (its place among the top layers) when it has none
  name: string // "Logo", "Tagline", "Background"
  kind: BannerLayer['type']
  lock: PartLock
  aiMay: string // what the AI may do with it, in plain words
}

export const LOCK_WORD: Record<PartLock, string> = { locked: 'Locked', position: 'Position locked', free: 'Free' }
export const LOCK_SHORT: Record<PartLock, string> = { locked: 'Locked', position: 'Position', free: 'Free' }
export const LOCK_HELP: Record<PartLock, string> = {
  locked: 'Locked: only you change it',
  position: 'Position locked: words or colour may change, not its place',
  free: 'Free: the AI may change or move it'
}

export const isPartLock = (v: unknown): v is PartLock => PART_LOCKS.includes(v as PartLock)

const KEY_RE = /^(#\d{1,2}|[A-Za-z0-9_-]{1,40})$/

export function cleanPartLocks(raw: unknown): PartLocks {
  const out: PartLocks = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 64)) if (KEY_RE.test(k) && isPartLock(v)) out[k] = v
  return out
}

const keyOf = (l: BannerLayer, i: number): string => l.id || `#${i}`

const NAMES: [RegExp, string][] = [
  [/^(bar|bg|back|background|base|strip|panel|card|plate)$/i, 'Background'],
  [/^logo|wordmark|brand/i, 'Logo'],
  [/^tag(line)?$/i, 'Tagline'],
  [/^title$/i, 'Title'],
  [/badge|pill|chip/i, 'Badge'],
  [/viewer|watching/i, 'Live viewers'],
  [/sub(scriber)?s?/i, 'Subscribers'],
  [/goal/i, 'Goal'],
  [/accent|dot/i, 'Colour dot']
]
const KIND: Record<BannerLayer['type'], string> = { shape: 'Shape', text: 'Words', image: 'Picture', logo: 'Logo', group: 'Group' }

// A part's name for people: from its id ("tagline" -> "Tagline"), else what it is.
export function partName(l: BannerLayer, i: number): string {
  if (l.type === 'logo') return 'Logo'
  const id = l.id ?? ''
  for (const [re, name] of NAMES) if (id && re.test(id)) return name
  if (id) return id.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase()).slice(0, 40)
  return `${KIND[l.type]} ${i + 1}`
}

const AI_MAY: Record<PartLock, string> = {
  locked: 'The AI can’t touch it',
  position: 'The AI may change its words or colour, not move it',
  free: 'The AI may change, hide or move it'
}

// The template's top-level parts (a group is one part), with the lock that applies.
export function bannerParts(t: BannerTemplate, saved: PartLocks = {}): BannerPart[] {
  return t.layers.map((l, i) => {
    const key = keyOf(l, i)
    const lock = saved[key] ?? l.lock ?? 'free'
    return { key, name: partName(l, i), kind: l.type, lock, aiMay: AI_MAY[lock] }
  })
}

// For the AI's prompt: which parts it must leave alone.
export function lockPromptText(parts: readonly BannerPart[]): string {
  const by = (k: PartLock) => parts.filter((p) => p.lock === k).map((p) => `${p.name} (${p.key})`)
  const lines: string[] = []
  if (by('locked').length) lines.push(`Locked (keep exactly as they are, never remove or move): ${by('locked').join(', ')}.`)
  if (by('position').length) lines.push(`Position locked (words, number display or colour may change; x, y, w, h and rotate must stay): ${by('position').join(', ')}.`)
  if (by('free').length) lines.push(`Free (may change, hide or move within the canvas): ${by('free').join(', ')}.`)
  lines.push('Never change a binding’s source or field, never type a number in, and keep the brand palette. Anything else is refused.')
  return lines.join('\n')
}

// ---- Enforcing the locks on a draft ----

type Box = { x: number; y: number; w: number; h: number }
const boxOf = (l: BannerLayer): Box | null => {
  const w = typeof l.w === 'number' ? l.w : null
  const h = typeof l.h === 'number' ? l.h : l.type === 'text' ? Math.round((l.size ?? 40) * 1.25 * Math.max(1, l.maxLines ?? 1)) : null
  return w && h ? { x: l.x, y: l.y, w, h } : null
}
const overlaps = (a: Box | null, b: Box | null): boolean => !!a && !!b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const PLACE = ['x', 'y', 'w', 'h', 'rotate'] as const
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const SLOT_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,31})\s*\}\}/g
function refsOf(l: BannerLayer, into: { slots: Set<string>; assets: Set<string> }): void {
  if (l.type === 'text') for (const m of String(l.text).matchAll(SLOT_RE)) into.slots.add(m[1])
  if (l.type === 'image') into.assets.add(l.asset)
  for (const v of Object.values(l)) if (typeof v === 'string') for (const m of v.matchAll(SLOT_RE)) into.slots.add(m[1])
  if (l.type === 'shape' && l.fill && typeof l.fill === 'object') for (const [, c] of l.fill.stops) for (const m of String(c).matchAll(SLOT_RE)) into.slots.add(m[1])
  if (l.type === 'group') for (const x of l.layers) refsOf(x, into)
}

// What a lock means for content: a logo, words or a picture that is locked shouldn't be covered.
const coverable = (l: BannerLayer) => l.type === 'logo' || l.type === 'text' || l.type === 'image' || l.type === 'group'

export function enforceLocks(before: BannerTemplate, after: BannerTemplate, saved: PartLocks = {}): { template: BannerTemplate; refused: string[] } {
  const out = structuredClone(after) as BannerTemplate
  const refused: string[] = []
  const refuse = (line: string) => {
    if (!refused.includes(line)) refused.push(line)
  }
  const parts = bannerParts(before, saved)
  const lockOf = new Map(parts.map((p) => [p.key, p]))
  const anyLock = parts.some((p) => p.lock !== 'free')
  const restored: BannerLayer[] = []
  const findAfter = (key: string, i: number) => (key.startsWith('#') ? (out.layers[i] && !out.layers[i].id ? i : -1) : out.layers.findIndex((l) => l.id === key))
  before.layers.forEach((l, i) => {
    const p = lockOf.get(keyOf(l, i))!
    if (p.lock === 'free') return
    const j = findAfter(p.key, i)
    if (p.lock === 'locked') {
      if (j < 0) {
        out.layers.splice(Math.min(i, out.layers.length), 0, structuredClone(l))
        refuse(`The ${p.name.toLowerCase()} is locked, so it stays.`)
      } else if (!same(out.layers[j], l)) {
        out.layers[j] = structuredClone(l)
        refuse(`The ${p.name.toLowerCase()} is locked, so it stays as it was.`)
      }
      restored.push(l)
      return
    }
    // position locked: words, number display and colour may change; the place and size stay
    if (j < 0) {
      out.layers.splice(Math.min(i, out.layers.length), 0, structuredClone(l))
      refuse(`The ${p.name.toLowerCase()} can’t be removed: its place is locked.`)
      restored.push(l)
      return
    }
    const a = out.layers[j] as unknown as Record<string, unknown>
    const b = l as unknown as Record<string, unknown>
    let moved = false
    for (const k of PLACE) {
      if (!same(a[k], b[k])) {
        moved = true
        if (b[k] === undefined) delete a[k]
        else a[k] = b[k]
      }
    }
    if (a.type !== b.type) {
      out.layers[j] = structuredClone(l)
      refuse(`The ${p.name.toLowerCase()}’s place is locked, so it stays where it is.`)
    } else if (moved) refuse(`The ${p.name.toLowerCase()}’s place is locked, so it stays where it is.`)
  })
  // The banner's size and the brand's colours: the owner's, once anything is locked.
  if (anyLock && !same(out.canvas, before.canvas)) {
    out.canvas = structuredClone(before.canvas)
    refuse('The banner’s size stays: some of its parts are locked.')
  }
  if (before.brand && !same(out.brand, before.brand)) {
    out.brand = structuredClone(before.brand)
    refuse('The brand colours stay as they are: only you can change them.')
  }
  // Numbers: where a number comes from never changes, and a number is never typed in.
  const bb = before.bindings ?? {}
  const ab = (out.bindings ??= {})
  for (const [name, b] of Object.entries(bb)) {
    const now = ab[name]
    // (a static caption's words may change; a static value that is a number may not)
    if (now && (now.source !== b.source || now.field !== b.field || (b.source === 'static' && now.value !== b.value && /\d{2,}/.test(now.value ?? '')))) {
      ab[name] = structuredClone(b)
      refuse('Where a number comes from can’t be changed by the AI: only shown or hidden.')
    }
  }
  for (const [name, b] of Object.entries(ab)) {
    if (!bb[name] && b.source === 'static' && /\d{2,}/.test(b.value ?? '')) {
      delete ab[name]
      refuse('The AI can show or hide numbers, never make them up.')
      for (const l of out.layers) if (l.type === 'text' && new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(l.text)) l.text = l.text.replace(new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'g'), '')
    }
  }
  // What restored parts need (their bindings, options, pictures) comes back with them.
  const need = { slots: new Set<string>(), assets: new Set<string>() }
  for (const l of restored) refsOf(l, need)
  for (const s of need.slots) {
    if (bb[s] && !ab[s]) ab[s] = structuredClone(bb[s])
    if (before.options?.[s] && !out.options?.[s]) (out.options ??= {})[s] = structuredClone(before.options[s])
  }
  for (const a of need.assets) if (before.assets?.[a] && !out.assets?.[a]) (out.assets ??= {})[a] = structuredClone(before.assets[a])
  if (!Object.keys(ab).length && !before.bindings) delete out.bindings
  // A free (or new) part may not newly cover a locked logo, words or picture.
  const lockedBoxes = before.layers
    .map((l, i) => ({ l, p: lockOf.get(keyOf(l, i))! }))
    .filter((x) => x.p.lock === 'locked' && coverable(x.l))
    .map((x) => ({ name: x.p.name, box: boxOf(x.l) }))
  if (lockedBoxes.length)
    out.layers = out.layers.filter((l, i) => {
      const key = keyOf(l, i)
      const p = lockOf.get(key)
      if (p && p.lock !== 'free') return true
      const prev = before.layers.find((x, k) => keyOf(x, k) === key) ?? null
      for (const lb of lockedBoxes) {
        if (!overlaps(boxOf(l), lb.box) || (prev && overlaps(boxOf(prev), lb.box))) continue
        if (prev) {
          const a = l as unknown as Record<string, unknown>
          for (const k of PLACE) a[k] = (prev as unknown as Record<string, unknown>)[k]
          refuse(`That would cover the ${lb.name.toLowerCase()}, which is locked, so the ${partName(l, i).toLowerCase()} stays where it was.`)
          return true
        }
        refuse(`A new part would cover the ${lb.name.toLowerCase()}, which is locked, so it was left out.`)
        return false
      }
      return true
    })
  return { template: out, refused }
}
