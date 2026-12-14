// Visual review: which of the earlier rounds' fixed views this round's packet holds, in whatever words (docs/qqloop.md).
// A view can't quietly disappear (so a problem can't be hidden by no longer photographing it), but the same view
// reworded ("Terraced landscapes at 1280 px" → "… at 1280 px (fit)") is the same view, a reference picture (the owner's
// sketch, the target) is carried over from its kept copy and is never retaken, and only a picture of the work that is
// in no form here is taken again. Before this, names were compared word for word, so a reworded view or a reference
// the helper didn't hand in again stopped the review with the owner's "couldn't take pictures" card. Pure: no files.

import type { QQState } from './qqLoop'
import { qqVisualState, type QQViewFacts, type QQVisualPacket, type QQVisualView } from './qqVisual'
import { qqViewWidth } from './qqViewNames'

export { qqViewWidth, qqGroupViewNames } from './qqViewNames'

export interface QQViewMatch {
  renamed: Record<string, string> // an earlier view's name → its name this round
  carry: QQVisualView[] // references not handed in again, from their kept copies: they join this round as they were
  missingReferences: string[] // references with no kept copy left: one short note, never a block
  retake: { name: string; url?: string; width?: number }[] // pictures of the work in no form here: taken again
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const STOP = new Set(['a', 'an', 'the', 'at', 'of', 'to', 'in', 'on', 'with', 'its', 'it', 'and', 'or', 's', 'px', 'is', 'for', 'from', 'by', 'this', 'that', 'next', 'still'])
const words = (t: string) => new Set(norm(t).split(' ').filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w)))
const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
// Only for states saved before facts were kept (2026-11-09): a name that says it is the target.
const REFERENCE_NAME = /\b(reference|sketch|mock ?up|mockup|wireframe|owner s)\b/

// A picture file's name without its folder and extension ("C:/shots/cache-ring-2560.png" → "cache-ring-2560").
const stem = (file: string) => (file.replace(/\\/g, '/').split('/').pop() ?? file).replace(/\.[a-z0-9]+$/i, '')

// How alike an earlier view and one of this round's are: 0 not the same; higher, surer. The same picture handed in
// (its source file) or the same name first; then one name the other's start with more words added; then most of the
// shorter name's words, at the same width.
export function qqViewLikeness(earlier: string, facts: QQViewFacts | undefined, view: Pick<QQVisualView, 'name' | 'parts' | 'width'>): number {
  const a = norm(earlier), b = norm(view.name)
  if (a === b) return 10
  if (facts?.sources?.length && view.parts.some((p) => p.source && facts.sources!.some((s) => samePath(s, p.source!)))) return 8
  // A game's views are often named after their picture files ("cache-ring-2560"): a picture file of that name is that view.
  if (view.parts.some((p) => p.role !== 'reference' && !!p.source && norm(stem(p.source)) === a)) return 7
  if ((qqViewWidth(earlier) ?? facts?.width) !== (qqViewWidth(view.name) ?? view.width)) return 0
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (short.split(' ').length >= 2 && long.startsWith(`${short} `)) return 6
  const x = words(earlier), y = words(view.name)
  const shared = [...x].filter((w) => y.has(w)).length
  const smaller = Math.min(x.size, y.size)
  return shared >= 2 && smaller > 0 && shared / smaller >= 0.5 ? 1 + shared / smaller : 0
}

// `exists`: whether a kept picture is still there (a reference with none left is noted, not carried).
export function qqMatchViews(s: QQState, packet: QQVisualPacket, o: { exists: (file: string) => boolean }): QQViewMatch {
  const v = qqVisualState(s)
  const out: QQViewMatch = { renamed: {}, carry: [], missingReferences: [], retake: [] }
  const exact = new Set(packet.views.map((x) => norm(x.name)))
  const gone = v.views.filter((n) => !exact.has(norm(n)))
  if (!gone.length) return out
  const fixed = new Set(v.views.map(norm))
  const free = packet.views.filter((x) => !fixed.has(norm(x.name)))
  // Best pairs first, each view of this round standing for one earlier view at most.
  const pairs = gone.flatMap((n) => free.map((x) => ({ n, x, score: qqViewLikeness(n, v.facts?.[n], x) }))).filter((p) => p.score > 0).sort((p, q) => q.score - p.score)
  const taken = new Set<QQVisualView>()
  for (const p of pairs) {
    if (out.renamed[p.n] || taken.has(p.x)) continue
    out.renamed[p.n] = p.x.name
    taken.add(p.x)
  }
  for (const n of gone) {
    if (out.renamed[n]) continue
    const facts = v.facts?.[n]
    const earlierPictures = (v.previous?.pictures ?? []).filter((p) => p.label.startsWith(`${n} · `))
    const reference = facts ? !!facts.reference : earlierPictures.length ? earlierPictures.every((p) => p.role === 'reference') || (!earlierPictures.some((p) => p.role) && REFERENCE_NAME.test(norm(n))) : REFERENCE_NAME.test(norm(n))
    if (reference) {
      const kept = (facts?.kept ?? earlierPictures.map((p) => ({ file: p.file, label: p.label.slice(n.length + 3) }))).filter((k) => o.exists(k.file))
      if (kept.length) out.carry.push({ name: n, parts: kept.map((k) => ({ label: k.label, role: 'reference', file: k.file, numbers: {}, by: 'evani' })) })
      else out.missingReferences.push(n)
      continue
    }
    out.retake.push({ name: n, ...(facts?.url ? { url: facts.url } : {}), ...((facts?.width ?? qqViewWidth(n)) ? { width: facts?.width ?? qqViewWidth(n) } : {}) })
  }
  return out
}

// The fixed views the next packet must hold, and where each was handed in before (its visual-review.json, its picture
// files), so Evani.App looks there too: a view the helper took again in the same place counts, listed or not, as long as
// its picture is newer than the helper's last change (qqVisualPacketCore.ts collectVisualPacket `want`). References are
// left out: they are carried over from their kept copies (qqMatchViews), never looked for again.
export interface QQWantedView { name: string; manifest?: string; sources?: string[] }
export function qqWantedViews(s: QQState | undefined): QQWantedView[] {
  if (!s) return []
  const v = qqVisualState(s)
  return v.views
    .filter((n) => !v.facts?.[n]?.reference)
    .map((name) => {
      const f = v.facts?.[name]
      return { name, ...(f?.manifest ? { manifest: f.manifest } : {}), ...(f?.sources?.length ? { sources: [...f.sources] } : {}) }
    })
}
