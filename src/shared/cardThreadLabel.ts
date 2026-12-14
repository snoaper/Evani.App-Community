// The thread's name on a "needs you" card's head line (AskUser.tsx; raised with it in qqLoopControl.ts).
//
// A thread's task can be the owner's whole message, and that may start with a reply quote ("Replying to 1 part of the
// conversation:\n> The side-by-side picture is in the Viewer…"). Shown raw and cut at a fixed length it read
// "Replying to 1 part of the conversation: > The side-by-side picture is in the Vie needs you" (owner, 15 Nov 2026): the
// quote cut mid-word and run into "needs you". Here: a "Topic:" line wins; else his own words after the quotes; else the
// first quote; one line, cut at a whole word with "…". The card shows "needs you" in its own place, never run on.
//
// Pure (tests/reviewCardReadable.test.mjs).

import { parseQuoted } from './replyQuote'

export const CARD_THREAD_MAX = 60

const firstLine = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.replace(/^\s*>\s?/, '').trim())
    .find((l) => l.length > 0) ?? ''

// Cut at a whole word with "…" (never part-way through one when a word boundary is near).
export function cutAtWord(text: string, max = CARD_THREAD_MAX): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[,;:(\-–—\s]+$/, '')}…`
}

export function cardThreadLabel(raw: string | undefined | null, max = CARD_THREAD_MAX): string {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  const topic = /^\s*Topic:\s*(.+)$/im.exec(text)?.[1]?.trim()
  if (topic) return cutAtWord(topic, max)
  // A reply quote's header, even when the text was cut short (no blank line after the quote).
  const quoted = /^Replying to \d+ parts? of the conversation:?\s*\n/i.test(text)
  if (quoted) {
    const { quotes, body } = parseQuoted(text)
    const own = firstLine(body)
    if (own) return cutAtWord(own, max)
    if (quotes.length) return cutAtWord(firstLine(quotes[0]), max)
    // Not parseable (cut inside the quotes): the first quoted line after the header.
    return cutAtWord(firstLine(text.replace(/^Replying to \d+ parts? of the conversation:?\s*\n/i, '')), max)
  }
  return cutAtWord(firstLine(text), max)
}
