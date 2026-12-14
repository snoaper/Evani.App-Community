// Comments on a document the owner is reading (components/MarkdownReader.tsx): what one comment is, the
// heading it sits under, and the one message that carries all of them to the AI. Pure text, no window.
// The flow (select text, comment, collect, one Send) and the message's layout (a numbered entry with its
// lines, the quoted words and the comment) follow Plannotator (backnotprop/plannotator, Apache-2.0 or MIT;
// see THIRD_PARTY_NOTICES.md). Written anew for this reader; no Plannotator code is copied here.
// Pinning a comment to its words is src/shared/docAnchor.ts. Spec: docs/spec/doc-comments.md.
// Tests: tests/docComments.test.mjs.

import { findQuote, type QuoteSelector } from './docAnchor'

export interface DocComment extends QuoteSelector {
  id: string
  comment: string // the owner's words
  lineStart?: number // the source lines of the block it was made in, as of when the file was opened
  lineEnd?: number
  headingPath: string[] // "Premium only", or ["Spec", "Premium only"]
  whole?: boolean // on the whole document: no quote, no lines
  changed?: boolean // its words are no longer in the text: still sent, with the quote as it was
}

// ---- Headings ----

export interface Heading {
  line: number // 1-based line in the source
  level: number
  title: string
}

// Words only: the inline marks a heading may carry are dropped.
function plainTitle(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, '') // closing hashes
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// The headings of a Markdown source, in order ("# Title" and "Title" over "====" or "----"), skipping code fences.
export function headingsOf(source: string): Heading[] {
  const lines = source.split(/\r?\n/)
  const out: Heading[] = []
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (fence === null) fence = f[1]
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^\s{0,3}[`~]+\s*$/.test(line)) fence = null
      continue
    }
    if (fence !== null) continue
    const atx = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line)
    if (atx) {
      const title = plainTitle(atx[2])
      if (title) out.push({ line: i + 1, level: atx[1].length, title })
      continue
    }
    const under = /^\s{0,3}(=+|-+)\s*$/.exec(lines[i + 1] ?? '')
    if (under && line.trim() && !/^\s{0,3}([-*+]\s|\d+[.)]\s|>|\|)/.test(line) && !/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      const title = plainTitle(line)
      if (title) out.push({ line: i + 1, level: under[1][0] === '=' ? 1 : 2, title })
      i++
    }
  }
  return out
}

// The headings a line sits under, outermost first: ["Evani.Link spec", "Premium only"].
export function headingPathAt(headings: Heading[], line: number): string[] {
  const stack: Heading[] = []
  for (const h of headings) {
    if (h.line > line) break
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop()
    stack.push(h)
  }
  return stack.map((h) => h.title)
}

// ---- Finding the words again ----

// The document's comments against its text now: those whose quote is no longer there are marked `changed`
// (and keep their original quote), the others are put back. `where` has the places found, by comment id.
export function locateComments<T extends DocComment>(text: string, comments: T[]): { comments: T[]; where: Map<string, { start: number; end: number }> } {
  const where = new Map<string, { start: number; end: number }>()
  const next = comments.map((c) => {
    if (c.whole) return c
    const found = findQuote(text, c)
    if (found) where.set(c.id, found)
    const changed = !found
    return changed === !!c.changed ? c : { ...c, changed }
  })
  return { comments: next, where }
}

// ---- The message ----

export const countWords = (n: number): string => `${n} ${n === 1 ? 'comment' : 'comments'}`

// A line range as words: "line 12", "lines 12–14".
export function linesWords(start?: number, end?: number): string {
  if (!start) return ''
  return end && end > start ? `lines ${start}–${end}` : `line ${start}`
}

const quoteBlock = (text: string): string =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')

// One message for all the comments on one file. `file` is the path the owner opened it from. The first line
// says whose comments they are and that the line numbers are as of when he opened it; each comment follows
// with the heading it sits under, its lines, the exact words in a quote block and his comment; the last line
// asks the AI to act on them.
export function buildCommentsMessage(file: string, comments: DocComment[]): string {
  const ordered = [...comments].sort((a, b) => Number(!!b.whole) - Number(!!a.whole) || (a.lineStart ?? 1e9) - (b.lineStart ?? 1e9) || a.hint - b.hint)
  const out: string[] = [`These are the owner's ${countWords(ordered.length)} on ${file} (line numbers are as of when he opened the file, so it may have moved on since).`, '']
  ordered.forEach((c, i) => {
    if (c.whole) {
      out.push(`### ${i + 1}. The whole document`, '', 'Comment:', c.comment.trim(), '')
      return
    }
    const where = [c.headingPath.length ? c.headingPath.join(' > ') : '', linesWords(c.lineStart, c.lineEnd)].filter(Boolean).join(' · ')
    out.push(`### ${i + 1}. ${where || 'In the text'}`, '')
    out.push(c.changed ? 'Selected text (it has changed since, so this is how it was):' : 'Selected text:')
    out.push(quoteBlock(c.exact), '', 'Comment:', c.comment.trim(), '')
  })
  out.push(`Please go through ${ordered.length === 1 ? 'this comment' : 'these comments'}, make the changes ${ordered.length === 1 ? 'it asks' : 'they ask'} for in the file (or answer ${ordered.length === 1 ? 'it' : 'them'} if ${ordered.length === 1 ? 'it asks' : 'they ask'} a question), and tell the owner what you did.`)
  return out.join('\n')
}
