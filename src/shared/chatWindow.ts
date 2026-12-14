// How much of an orchestrator chat Evani.App keeps live, how the chat groups its
// items into rows, and the windowing sums of the scrolling list that draws only
// the rows on screen (VirtualList.tsx). The whole conversation is always in the
// Transcript; the chat keeps the latest few hundred items, so a chat that runs
// for days doesn't grow the window's memory, or what a project switch sends
// over, without limit. Plain logic shared by main (chat.ts), the window
// (chatStore.ts, ChatMessages.tsx) and the tests (tests/chatWindow.test.mjs).

import type { ChatItem } from './types'
import { generatedImageOfToolOutput } from './generatedImages'

// A chat with more than CHAT_TRIM_AT items is cut back to its newest CHAT_KEEP
// (in steps, so it isn't trimmed on every new item), keeping older items that
// still need you (e.g. a question waiting for an answer).
export const CHAT_KEEP = 500
export const CHAT_TRIM_AT = 600

// The items to keep, oldest first, or null when nothing needs trimming.
export function trimItems<T>(items: T[], keep: (item: T) => boolean = () => false, trimAt = CHAT_TRIM_AT, keepCount = CHAT_KEEP): T[] | null {
  if (items.length <= trimAt) return null
  const from = items.length - keepCount
  const kept: T[] = []
  for (let i = 0; i < from; i++) if (keep(items[i])) kept.push(items[i])
  return kept.concat(items.slice(from))
}

// ---- Very long messages ----
// A message longer than this (e.g. a pasted log) shows its start and a "Show all"
// button: drawn in full, one can be tens of thousands of pixels tall and stall scrolling.
export const FOLD_CHARS = 3000
export const FOLD_LINES = 60
export const FOLDED_CHARS = 1200 // what's shown while folded
export const FOLDED_LINES = 20

// The text to show while folded, or null when the message isn't long enough to fold.
export function foldedText(text: string): string | null {
  const lines = text.split('\n')
  if (text.length <= FOLD_CHARS && lines.length <= FOLD_LINES) return null
  const head = lines.slice(0, FOLDED_LINES).join('\n')
  return (head.length > FOLDED_CHARS ? head.slice(0, FOLDED_CHARS) : head).trimEnd() + '…'
}

// ---- Rows ----

type ToolItem = Extract<ChatItem, { kind: 'tool' }>
type NoticeItem = Extract<ChatItem, { kind: 'notice' }>
// `repeats`: a plain notice shown this many times in a row, drawn as one line (display only: every stored item is kept).
export type ChatBlock = { type: 'item'; id: string; item: ChatItem; repeats?: number } | { type: 'steps'; id: string; tools: ToolItem[] }

// The same plain notice again, right after itself (no button, card or detail of its own).
const plainNotice = (x: ChatItem): x is NoticeItem => x.kind === 'notice' && !x.link && !x.detail && !x.next && !x.source
const sameNotice = (a: ChatItem, b: ChatItem): boolean => plainNotice(a) && plainNotice(b) && a.text === b.text && a.tone === b.tone

// Consecutive tool calls are shown together as one block of steps, and a run of the same notice as one line
// (its latest, so its time is the last one). `previous`: the last result, whose blocks are reused when nothing
// in them changed, so a streamed reply only re-renders its own row.
export function toBlocks(items: ChatItem[], previous: ChatBlock[] = []): ChatBlock[] {
  const blocks: ChatBlock[] = []
  for (const item of items) {
    const last = blocks[blocks.length - 1]
    if (item.kind === 'tool' && last?.type === 'steps') last.tools.push(item)
    else if (item.kind === 'tool') blocks.push({ type: 'steps', id: item.id, tools: [item] })
    else if (last?.type === 'item' && sameNotice(last.item, item)) {
      last.item = item
      last.repeats = (last.repeats ?? 1) + 1
    } else blocks.push({ type: 'item', id: item.id, item })
  }
  if (!previous.length) return blocks
  const before = new Map(previous.map((b) => [b.id, b]))
  return blocks.map((b) => {
    const old = before.get(b.id)
    if (!old || old.type !== b.type) return b
    if (b.type === 'item') return old.type === 'item' && old.item === b.item && old.repeats === b.repeats ? old : b
    const tools = old.type === 'steps' ? old.tools : []
    return tools.length === b.tools.length && tools.every((t, i) => t === b.tools[i]) ? old : b
  })
}

// A row's height in px before it's drawn and measured (12px gap included),
// fitted to real rows (scripts/chat-perf-live.mjs --calibrate): a reply's line is
// about 100 characters and 20px, a message bubble's about 65 and 19px.
export function estimateBlock(block: ChatBlock): number {
  if (block.type === 'steps') return 12 + 22 + (block.tools.some((t) => t.images?.length) ? 84 : 0) + 400 * block.tools.filter((t) => generatedImageOfToolOutput(t.name, t.output)).length
  const item = block.item
  const lines = (text: string, perLine: number) => text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0)
  switch (item.kind) {
    case 'user': {
      const notes = (item.images ? 1 : 0) + (item.thread !== undefined || item.forwardedFrom !== undefined || item.remote || item.workerReport ? 1 : 0) + (item.steer ? 1 : 0)
      const folded = foldedText(item.text)
      return 12 + 17 + 19 * (lines(folded ?? item.text, 65) + notes + (folded ? 1 : 0)) + (item.brief ? 22 : 0)
    }
    case 'assistant':
      return 12 + 20 * lines(item.text, 100)
    case 'permission':
      return 12 + 64
    case 'notice':
      return 12 + 17 * lines(item.text, 110)
    case 'x-draft':
      return 12 + 34
    case 'generated-image':
      return 12 + 400 // the picture (up to 360px high) and its caption
    default:
      return 12 + 150 // cards
  }
}

// ---- Windowing ----

// The first item whose bottom edge is below y. `tops[i]` is where item i
// starts and tops[count] the total height.
export function indexAt(tops: ArrayLike<number>, count: number, y: number): number {
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tops[mid + 1] > y) hi = mid
    else lo = mid + 1
  }
  return lo
}

// Whether the list keeps following its bottom after a scroll event. Scrolling up,
// even a little, stops it at once (a reply streaming in won't pull you back down);
// it starts again only once you're back within `within` px of the bottom (and not
// still holding the scroll bar). The list getting shorter can move it up too, but
// that leaves it right at the bottom, so it keeps following.
export function followsAfterScroll(s: { following: boolean; before: number; top: number; gap: number; within: number; holding?: boolean }): boolean {
  if (s.top < s.before - 0.5 && s.gap > 1) return false
  if (s.gap < s.within && !s.holding) return true
  return s.following
}

// Whether the list must redraw: some item it needs now isn't drawn. Drawing more than
// is needed is fine until then. (Redrawing whenever the needed range merely differed
// could go on for ever: drawing a row can change the list's own size, e.g. a row wider
// than the list brings up a horizontal scroll bar, so that row isn't needed any more,
// and taking it away removes the bar again. That froze the window, React error #185.)
export function needsRedraw(drawn: { start: number; end: number }, needed: { start: number; end: number }): boolean {
  return needed.start < drawn.start || needed.end > drawn.end
}

// The items to draw for a view (scrollTop and height), with `margin` px above and below.
export function visibleRange(tops: ArrayLike<number>, count: number, top: number, height: number, margin: number): { start: number; end: number } {
  if (!count) return { start: 0, end: 0 }
  return { start: indexAt(tops, count, top - margin), end: indexAt(tops, count, top + height + margin) + 1 }
}
