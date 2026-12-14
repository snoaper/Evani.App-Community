// "Compare before & after" for a thread's web pages: the visual review a
// "ready to check" card offers when the thread changed web pages (instead of a
// list of index.html files to open one by one). Plain data and pure helpers,
// shared by the main process (src/main/visualReview.ts serves the two versions)
// and the window (src/renderer/src/components/VisualCompare.tsx shows them side
// by side and highlights the changed words). No imports.
//
//   which review   web pages (.html/.htm) -> the page-by-page comparison here;
//                  an app App Studio reviews (a dev-server app, no plain pages)
//                  -> App Studio's before-and-after; anything else -> the card
//                  as it was
//   whose work     only the thread's own: its commits (made while it worked),
//                  or its uncommitted edits. Uncommitted pages another thread
//                  also changed are "mixed", and the card says so
//   the text diff  the words of each side's rendered page, compared (Myers);
//                  added words are marked on the after side, removed words on
//                  the before side

import { isUserFacingPath } from './userPages'

// ---- Which pages ----

export const isWebPage = (rel: string): boolean => /\.html?$/i.test(rel)

// A web page users can see: not a test sample, fixture, dependency, dot-folder or build copy (userPages.ts).
export const isUserPage = (rel: string): boolean => isWebPage(rel) && isUserFacingPath(rel)

// Files a static site serves next to its pages (a change to one shows on them).
export const isSiteAsset = (rel: string): boolean => /\.(css|js|mjs|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf)$/i.test(rel)

const norm = (rel: string) => rel.replace(/\\/g, '/').replace(/^\.?\/+/, '')
const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

export const MAX_PAGES = 30

// The pages to compare for a set of changed files (repo-relative): the web
// pages themselves, then (when `hasFile` can tell) the nearest index.html above
// a changed stylesheet, script or picture. `isAppShell`: a page that's only a
// framework app's shell (its index.html), which a plain server can't show.
export function pagesFor(files: readonly string[], o: { hasFile?: (rel: string) => boolean; isAppShell?: (rel: string) => boolean } = {}): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (rel: string) => {
    const k = rel.toLowerCase()
    if (seen.has(k) || out.length >= MAX_PAGES || o.isAppShell?.(rel)) return
    seen.add(k)
    out.push(rel)
  }
  for (const f of files.map(norm)) if (isUserPage(f)) add(f)
  if (o.hasFile) {
    for (const f of files.map(norm)) {
      if (!isSiteAsset(f) || !isUserFacingPath(f)) continue
      for (let dir = dirOf(f); ; dir = dirOf(dir)) {
        const page = join(dir, 'index.html')
        if (o.hasFile(page)) {
          add(page)
          break
        }
        if (!dir) break
      }
    }
  }
  return out
}

// Where a page's site starts (so links like "/pricing/" work): the shallowest
// folder above it (or its own) with an index.html. Without one, its own folder.
export function siteRootFor(page: string, hasFile: (rel: string) => boolean): string {
  const dirs: string[] = []
  for (let dir = dirOf(norm(page)); ; dir = dirOf(dir)) {
    dirs.unshift(dir)
    if (!dir) break
  }
  return dirs.find((d) => hasFile(join(d, 'index.html'))) ?? dirOf(norm(page))
}

// ---- What a ready card offers ----

export type VisualScope = 'commit' | 'working' | 'mixed'

export interface VisualCard {
  review: 'pages' | 'studio' // the page-by-page comparison, or App Studio's
  pages: number // web pages changed (0 for 'studio')
  committed: number // of them, in the thread's own commits
  working: number // of them, uncommitted
  scope: VisualScope
  commits?: string[] // the thread's own commits (short hashes, newest first)
  others?: string[] // other threads that also changed its uncommitted pages ('mixed')
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

function commitWords(commits: readonly string[] | undefined): string {
  if (!commits?.length) return 'its commit'
  return commits.length === 1 ? `commit ${commits[0]}` : `${commits.length} commits (${commits.slice(0, 3).join(', ')}${commits.length > 3 ? '…' : ''})`
}

// The card's line under the question.
export function visualSummary(v: VisualCard): string {
  if (v.review === 'studio') {
    return v.scope === 'commit' ? `Its changes are in ${commitWords(v.commits)}.` : 'Its changes aren’t committed yet.'
  }
  const what = plural(v.pages, 'page')
  let line =
    v.committed && v.working
      ? `${what} changed: ${v.committed} in ${commitWords(v.commits)}, ${v.working} not committed yet.`
      : v.committed
        ? `${what} changed in ${commitWords(v.commits)}.`
        : `${what} changed, not committed yet.`
  if (v.scope === 'mixed' && v.others?.length) {
    const who = v.others.length === 1 ? `Another thread (“${clip(v.others[0], 60)}”)` : `${v.others.length} other threads`
    line += ` ${who} also changed some of these pages without committing, so the comparison may show some of their edits too.`
  }
  return line
}

// The pages are compared on the card's Compare view, so "What to check" doesn't list them again.
export function withoutComparedPages<T extends { files: { kind: string }[] }>(files: T | null | undefined, visual: VisualCard | undefined): T | null | undefined {
  if (!files || visual?.review !== 'pages') return files
  return { ...files, files: files.files.filter((f) => f.kind !== 'web') }
}

// ---- The comparison itself ----

export type CompareWidth = 'desktop' | 'tablet' | 'phone'
export const COMPARE_WIDTHS: Record<CompareWidth, { label: string; width: number }> = {
  desktop: { label: 'Desktop', width: 1280 },
  tablet: { label: 'Tablet', width: 820 },
  phone: { label: 'Phone', width: 390 }
}

export type PageStatus = 'changed' | 'added' | 'removed'

export interface VisualPage {
  path: string // repo-relative
  status: PageStatus
  summary: string // a short line on what changed
  before?: string // the address of its before version (none when it's new)
  after?: string // the address of its after version (none when it was removed)
  beforeLabel: string // e.g. "Before commit da1afe1"
  afterLabel: string // e.g. "Commit da1afe1", "Working copy"
}

export interface VisualSession {
  kind: 'pages'
  id: string
  projectId: string
  agentId: string
  title: string // the thread's task
  pages: VisualPage[]
  notes: string[] // plain-words caveats (mixed edits, newer changes not shown...)
}

export type VisualOpenResult = VisualSession | { kind: 'studio'; appId: string } | { kind: 'none'; why: string }

// Is there something to compare now (src/main/visualReview.ts visualStatus)? Asked when a card is shown and again on
// click; `why` is the main process's plain reason, kept for the button's tooltip.
export type VisualStatus = { ok: true; review: 'pages' | 'studio' } | { ok: false; why: string }

// The card's short note when there's nothing to compare any more (the owner's default: a greyed-out button plus a
// short "couldn't be found" note, 2026-11-15).
export const COMPARE_MISSING = 'The changes to compare couldn’t be found.'

// ---- Text diff ----

// The words of a text, as both sides' pages split them.
export const wordsOf = (text: string): string[] => text.match(/\S+/g) ?? []

export interface WordDiff {
  removed: number[] // indices into the before words
  added: number[] // indices into the after words
}

// Words removed from `a` and added in `b` (a shortest edit script, Myers).
// Past `maxCost` edits it gives up on precision and marks the whole changed
// middle (it stays quick on pages that were rewritten from scratch).
export function diffWords(a: readonly string[], b: readonly string[], maxCost = 1500): WordDiff {
  let lo = 0
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++
  let endA = a.length
  let endB = b.length
  while (endA > lo && endB > lo && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - lo
  const m = endB - lo
  const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i)
  if (!n || !m) return { removed: range(lo, endA), added: range(lo, endB) }
  const max = Math.min(n + m, maxCost)
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[lo + x] === b[lo + y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
  }
  if (found < 0) return { removed: range(lo, endA), added: range(lo, endB) }
  // Walk back through the trace.
  const removed: number[] = []
  const added: number[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const t = trace[d] // v before step d, for k in [-d-1, d+1]
    const at = (k: number) => t[k + d + 1]
    const k = x - y
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const prevK = down ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
    }
    if (down) added.push(lo + prevY)
    else removed.push(lo + prevX)
    x = prevX
    y = prevY
  }
  return { removed: removed.reverse(), added: added.reverse() }
}

// Runs of neighbouring indices, as phrases ("new words here").
export function phrases(words: readonly string[], indices: readonly number[], max = 3, chars = 70): string[] {
  const out: string[] = []
  let run: number[] = []
  const flush = () => {
    if (run.length && out.length < max) out.push(clip(run.map((i) => words[i]).join(' '), chars))
    run = []
  }
  for (const i of indices) {
    if (run.length && i !== run[run.length - 1] + 1) flush()
    run.push(i)
  }
  flush()
  return out
}

// One short line on what changed in a page's text.
export function changeLine(before: readonly string[], after: readonly string[], diff: WordDiff = diffWords(before, after)): string {
  if (!before.length && after.length) return `New page (${plural(after.length, 'word')}).`
  if (before.length && !after.length) return 'Removed.'
  if (!diff.added.length && !diff.removed.length) return 'Same words; the look or layout may have changed.'
  const counts = [diff.added.length ? `${plural(diff.added.length, 'word')} added` : '', diff.removed.length ? `${diff.removed.length} removed` : '']
    .filter(Boolean)
    .join(', ')
  // The biggest new phrase (else the biggest removed one) as the example.
  const biggest = (list: string[]) => list.sort((x, y) => y.length - x.length)[0]
  const sample = biggest(phrases(after, diff.added, 50)) ?? biggest(phrases(before, diff.removed, 50))
  return `${counts}${sample ? `: “${sample}”` : ''}.`
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  middot: '·',
  bull: '•'
}

// The visible text of a page's HTML (its body; no scripts, styles or comments), roughly as a browser shows it.
export function htmlText(html: string): string {
  let t = String(html ?? '')
  const body = /<body\b[^>]*>/i.exec(t)
  if (body) t = t.slice(body.index + body[0].length)
  t = t
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  t = t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all
    }
    return ENTITIES[e.toLowerCase()] ?? all
  })
  return t.replace(/\s+/g, ' ').trim()
}

// ---- Messages between the window and the pages (the script VisualCompare injects) ----

export const COMPARE_SCRIPT_PATH = '/__vibedeck_compare__.js'
export const MAX_PAGE_WORDS = 60_000
