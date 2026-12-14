// The window side of the reader's comments (components/MarkdownReader.tsx): the document's text as one
// string (every text piece of the drawn page, run together), a selection turned into places in that string,
// and a place turned back into a Range to highlight. The rest (the quote, finding it again, the message) is
// src/shared/docAnchor.ts and src/shared/docComments.ts. The idea is the W3C Web Annotation model's
// TextQuoteSelector and tilgovi/dom-anchor-text-quote (MIT); no code is copied.

// Where a point in the page is, as a count of characters from the start of `root`.
export function offsetOfPoint(root: HTMLElement, node: Node, offset: number): number {
  const r = document.createRange()
  r.setStart(root, 0)
  r.setEnd(node, offset)
  return r.toString().length
}

// The places of a selected Range in the root's text, or null if it isn't inside the root.
export function offsetsOfRange(root: HTMLElement, range: Range): { start: number; end: number } | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null
  return { start: offsetOfPoint(root, range.startContainer, range.startOffset), end: offsetOfPoint(root, range.endContainer, range.endOffset) }
}

// A Range over text[start, end) of the root's text. The start belongs to the piece it begins in (not the one
// that ends there); the end to the piece it ends in.
export function rangeAt(root: HTMLElement, start: number, end: number): Range | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let at = 0
  let startSet = false
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = (n as Text).data.length
    if (!startSet && start < at + len) {
      range.setStart(n, start - at)
      startSet = true
    }
    if (startSet && end <= at + len) {
      range.setEnd(n, end - at)
      return range
    }
    at += len
  }
  return null
}

// The source lines of the blocks a Range touches (the data-line-* marks of shared/rehypeLines.ts).
export function linesOfRange(range: Range): { lineStart?: number; lineEnd?: number } {
  const mark = (node: Node, which: 'start' | 'end'): number | undefined => {
    const el = node instanceof Element ? node : node.parentElement
    const v = el?.closest(`[data-line-${which}]`)?.getAttribute(`data-line-${which}`)
    const n = v ? Number(v) : NaN
    return Number.isFinite(n) ? n : undefined
  }
  const lineStart = mark(range.startContainer, 'start')
  const lineEnd = mark(range.endContainer, 'end')
  return { lineStart, lineEnd: lineEnd !== undefined && lineStart !== undefined && lineEnd < lineStart ? lineStart : lineEnd }
}

// The page's own highlights (CSS Custom Highlight API): drawn over the text without changing it, so what
// React drew is left alone. Missing (an older engine): nothing is drawn and the list still works.
type HighlightRegistry = Map<string, unknown>
const registry = (): HighlightRegistry | null => {
  const css = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS
  const H = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  return css?.highlights && H ? css.highlights : null
}

export const highlightsSupported = (): boolean => registry() !== null

export function setHighlight(name: string, ranges: Range[]): void {
  const reg = registry()
  if (!reg) return
  if (!ranges.length) {
    reg.delete(name)
    return
  }
  const H = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight
  reg.set(name, new H(...ranges))
}
