// The chat's search box (ChatSearch.tsx, ChatMessages.tsx): which words of the
// orchestrator chat it looks through, how matches are counted, and how the
// active match moves. It only reads the messages; nothing here changes them.
//
// It looks through the words you can normally see in your messages and the
// orchestrator's replies (not inside folded tool steps, cards or helper
// details). Matching ignores capitals and finds plain substrings; matches
// don't overlap ("aa" in "aaaa" is 2). The same rules count the text drawn on
// screen, so "n of m" and the highlights agree.

import type { ChatItem } from './types'
import { foldedText } from './chatWindow'
import { parseQuoted } from './replyQuote'
import { stripQQMarkers } from './qqLoop'

// The needle as matched: trimmed and lower-cased. Empty: no search.
export function searchNeedle(query: string): string {
  return query.trim().toLowerCase()
}

// How many times the needle is in the text (case-insensitive, no overlaps).
export function countMatches(text: string, needle: string): number {
  if (!needle) return 0
  const hay = text.toLowerCase()
  let n = 0
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) n++
  return n
}

// Where each match starts in the text (case-insensitive, no overlaps).
export function matchOffsets(text: string, needle: string): number[] {
  const out: number[] = []
  if (!needle) return out
  const hay = text.toLowerCase()
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) out.push(at)
  return out
}

// A reply's markdown as the words it shows: the formatting marks, link
// addresses and code fences' language lines go; the words stay. Close to what
// react-markdown draws, which is what the highlights search.
export function markdownPlainText(md: string): string {
  const out: string[] = []
  let fence: string | null = null
  for (const line of md.replace(/\r\n?/g, '\n').split('\n')) {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && !line.trim().slice(open[1].length).trim()) fence = null
      else out.push(line)
      continue
    }
    if (open) {
      fence = open[1]
      continue
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) continue // a rule
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-') && line.includes('|')) continue // a table's divider
    let text = line
      .replace(/^\s{0,3}#{1,6}\s+/, '') // heading
      .replace(/^(\s*>\s?)+/, '') // quote
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '') // list item (and task box)
    text = inline(text)
    if (text.includes('|') && /^\s*\|/.test(line)) text = text.replace(/^\s*\|\s*|\s*\|\s*$/g, '').split(/\s*\|\s*/).join('\n')
    out.push(text)
  }
  return out.join('\n')
}

function inline(text: string): string {
  // Inline code: its words as they are (no other marks inside it).
  const codes: string[] = []
  text = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_m, _t, code: string) => {
    codes.push(code.length > 1 && code.startsWith(' ') && code.endsWith(' ') ? code.slice(1, -1) : code)
    return `\u0000${codes.length - 1}\u0000`
  })
  text = text
    .replace(/<\/?[A-Za-z][^>]*>/g, '') // raw html tags
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '') // images draw no words
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links: their words
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1') // reference links
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1') // autolinks
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w])/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, '$1') // escapes
  return text.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)])
}

// The words a chat item shows that the search looks through. `fullyShown`:
// a long message of yours that "Show all" opened (otherwise its folded start).
export function searchableText(item: ChatItem, fullyShown = false): string {
  if (item.kind === 'user') {
    const text = item.submitted?.revisions.at(-1)?.text ?? item.text
    const { quotes, body } = parseQuoted(text)
    const shownBody = body.trim() || !quotes.length ? (fullyShown ? body : foldedText(body) ?? body) : ''
    return [...quotes, shownBody].join('\n')
  }
  if (item.kind === 'assistant') return markdownPlainText(stripQQMarkers(item.text))
  return ''
}

export interface SearchHit {
  key: string // the row's key
  count: number
}

// Rows with matches, in chat order, and the total.
export function findHits(rows: { key: string; text: string }[], query: string): { hits: SearchHit[]; total: number } {
  const needle = searchNeedle(query)
  const hits: SearchHit[] = []
  let total = 0
  if (!needle) return { hits, total }
  for (const row of rows) {
    const count = countMatches(row.text, needle)
    if (count) {
      hits.push({ key: row.key, count })
      total += count
    }
  }
  return { hits, total }
}

// The active match: which row, and which match inside it (0 = its first).
export interface SearchSpot {
  key: string
  occurrence: number
}

// Its place in the whole list, from 0 (or -1 if it isn't there any more).
export function ordinalOf(hits: SearchHit[], spot: SearchSpot | null): number {
  if (!spot) return -1
  let n = 0
  for (const hit of hits) {
    if (hit.key === spot.key) return n + Math.min(spot.occurrence, hit.count - 1)
    n += hit.count
  }
  return -1
}

// The match at a place in the whole list (wrapping round both ways).
export function spotAt(hits: SearchHit[], ordinal: number): SearchSpot | null {
  const total = hits.reduce((n, h) => n + h.count, 0)
  if (!total) return null
  let at = ((ordinal % total) + total) % total
  for (const hit of hits) {
    if (at < hit.count) return { key: hit.key, occurrence: at }
    at -= hit.count
  }
  return null
}

// The match to start on for a new search: the newest (the chat's bottom, where you are).
export function firstSpot(hits: SearchHit[]): SearchSpot | null {
  const last = hits[hits.length - 1]
  return last ? { key: last.key, occurrence: last.count - 1 } : null
}

// Enter / ↓ (1) and Shift+Enter / ↑ (-1). A spot that has gone (its message
// left the chat) starts again from the newest.
export function stepSpot(hits: SearchHit[], spot: SearchSpot | null, direction: 1 | -1): SearchSpot | null {
  const at = ordinalOf(hits, spot)
  if (at < 0) return firstSpot(hits)
  return spotAt(hits, at + direction)
}

// The words shown next to the box.
export function searchCounter(query: string, hits: SearchHit[], spot: SearchSpot | null): string {
  if (!searchNeedle(query)) return ''
  const total = hits.reduce((n, h) => n + h.count, 0)
  if (!total) return 'No results'
  const at = ordinalOf(hits, spot)
  return `${at < 0 ? 0 : at + 1} of ${total}`
}
