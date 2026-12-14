// Pinning a comment to a place in a document by the words it is about, so it still finds its place when
// the text around it changes. Pure text, no window: the reader (components/MarkdownReader.tsx) turns a
// selection into offsets in the document's text, and this file does the rest (docs/spec/doc-comments.md).
//
// The idea is the W3C Web Annotation model's TextQuoteSelector (https://www.w3.org/TR/annotation-model/):
// keep the exact quote plus a few characters before and after it, with its place as a hint only; to find
// it again, look for the quote and, when it occurs more than once, take the one whose neighbours agree
// best. The shape of `selectorFor` and `findQuote` follows tilgovi/dom-anchor-text-quote (MIT), written
// again here without copying any of its code. Tests: tests/docAnchor.test.mjs.

// How many characters on each side are kept (the W3C model's usual few dozen).
export const CONTEXT_CHARS = 32

export interface QuoteSelector {
  exact: string // the selected words, exactly
  prefix: string // up to CONTEXT_CHARS characters just before it
  suffix: string // up to CONTEXT_CHARS characters just after it
  hint: number // where it started when it was made: only breaks a tie, never decides
}

// A selection often takes the line break or spaces around a paragraph (a triple click does). Moves the
// ends in over whitespace; null when only whitespace was selected.
export function trimSelection(text: string, start: number, end: number): { start: number; end: number } | null {
  let s = Math.max(0, Math.min(start, end))
  let e = Math.min(text.length, Math.max(start, end))
  while (s < e && /\s/.test(text[s])) s++
  while (e > s && /\s/.test(text[e - 1])) e--
  return e > s ? { start: s, end: e } : null
}

// The selector for text[start, end).
export function selectorFor(text: string, start: number, end: number): QuoteSelector {
  return {
    exact: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - CONTEXT_CHARS), start),
    suffix: text.slice(end, end + CONTEXT_CHARS),
    hint: start
  }
}

// How many characters at the end of `a` equal the end of `b`.
function commonTail(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++
  return n
}

// How many characters at the start of `a` equal the start of `b`.
function commonHead(a: string, b: string): number {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return n
}

const MAX_MATCHES = 5000

// Where the quote is in `text` now: the occurrence whose surroundings agree best with what was kept
// (ties go to the one nearest the old place). null: the quote is no longer there, word for word, so the
// text has changed; nothing is guessed.
export function findQuote(text: string, sel: QuoteSelector): { start: number; end: number } | null {
  if (!sel.exact) return null
  let best = -1
  let bestScore = -1
  let bestDistance = Infinity
  let from = 0
  for (let seen = 0; seen < MAX_MATCHES; seen++) {
    const at = text.indexOf(sel.exact, from)
    if (at < 0) break
    const before = text.slice(Math.max(0, at - CONTEXT_CHARS), at)
    const after = text.slice(at + sel.exact.length, at + sel.exact.length + CONTEXT_CHARS)
    const score = commonTail(before, sel.prefix) + commonHead(after, sel.suffix)
    const distance = Math.abs(at - sel.hint)
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      best = at
      bestScore = score
      bestDistance = distance
    }
    from = at + 1
  }
  return best < 0 ? null : { start: best, end: best + sel.exact.length }
}

// A cut-down quote for a list: whitespace folded, shortened with "…". The full words stay in the title.
export function shortenQuote(quote: string, max = 80): string {
  const flat = quote.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}
