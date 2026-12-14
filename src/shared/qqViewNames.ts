// Visual review's view names, read for their width and said in groups (docs/qqloop.md). A leaf: no imports, so the
// review's texts (qqVisual.ts, qqCaptureHelp.ts) and its matching (qqVisualViews.ts) can all use it.
//
// Why grouped: a game's review on 26 Nov 2026 named 25 views it couldn't find, one long sentence each ("cache-ring-2560"
// isn't in this round's pictures, and Evani.App can't take it itself…), so the owner's screen was a wall of repeats and
// the helper couldn't see what to hand in. Now the same view at several widths is one entry: "cache-ring (700, 2560 px)".

const MIN_WIDTH = 200
const MAX_WIDTH = 4000
const inRange = (n: number) => n >= MIN_WIDTH && n <= MAX_WIDTH

// The width a view's name gives, if any: "… at 700 px", "… 1280px", or a game's file-like "cache-ring-2560" (a 3- or
// 4-digit number ending the name after a dash, underscore or space, between 200 and 4,000).
export function qqViewWidth(name: string): number | undefined {
  const px = /\b(\d{3,4})\s*px\b/i.exec(name)
  if (px) return Number(px[1])
  const tail = /(?:^|[-_ ])(\d{3,4})\s*$/.exec(name.trim())
  return tail && inRange(Number(tail[1])) ? Number(tail[1]) : undefined
}

// The name without its width: "cache-ring-2560" → "cache-ring", "Landing at 1280 px (fit)" → "Landing (fit)".
function withoutWidth(name: string): string {
  const out = name
    .replace(/\s*(?:\bat\s+)?\b\d{3,4}\s*px\b/i, '')
    .replace(/(?:[-_ ])\d{3,4}\s*$/, (m) => (inRange(Number(m.replace(/\D/g, ''))) ? '' : m))
    .replace(/\s{2,}/g, ' ')
    .replace(/[-_,:\s]+$/, '')
    .trim()
  return out || name.trim()
}

// Names in groups, in the order first seen: one view at several widths is one entry ("cache-ring (700, 2560 px)"), each
// in quotes; a view at one width only keeps its own name. Past `max` entries: "and N more". Never empty for a non-empty list.
export function qqGroupViewNames(names: readonly string[], max = 30): string {
  const groups = new Map<string, { base: string; widths: number[]; plain: string[]; first?: string }>()
  for (const raw of names) {
    const name = raw.trim()
    if (!name) continue
    const width = qqViewWidth(name)
    const base = width ? withoutWidth(name) : name
    const key = base.toLowerCase()
    const g = groups.get(key) ?? { base, widths: [], plain: [] }
    if (width) { if (!g.widths.includes(width)) g.widths.push(width); g.first ??= name } else if (!g.plain.includes(name)) g.plain.push(name)
    groups.set(key, g)
  }
  const said: string[] = []
  for (const g of groups.values()) {
    for (const p of g.plain) said.push(`"${p}"`)
    if (g.widths.length === 1 && g.first) said.push(`"${g.first}"`)
    else if (g.widths.length) said.push(`"${g.base}" (${[...g.widths].sort((a, b) => a - b).join(', ')} px)`)
  }
  if (said.length <= max) return said.join(', ')
  return `${said.slice(0, max).join(', ')} and ${said.length - max} more`
}
