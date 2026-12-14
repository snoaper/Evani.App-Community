// Evani.Live's viewer poll (the phone stream deck's "Start poll" button, src/shared/streamDeck.ts live.poll.toggle):
// the smallest poll the button needs. Starting posts one line in the live chat ("Poll: … Type 1 for …, 2 for …");
// viewers answer with a number; each viewer's last number counts; ending posts the result in the chat and in the
// tab's notes. Nothing else: no YouTube poll API, no overlay. Pure, so tests can run it.

import type { LiveChatMessage } from '../shared/liveStream'

export interface LivePoll {
  question: string
  options: string[]
  startedAt: number
  broadcastId: string
}

export const POLL_CHAT_MAX = 200 // YouTube's live chat line

const fit = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)

export function pollStartText(question: string, options: readonly string[]): string {
  const choices = options.map((o, i) => `${i + 1} for ${o}`).join(', ')
  return fit(`📊 Poll: ${question} Type ${choices}.`, POLL_CHAT_MAX)
}

// The votes so far: one per viewer (their last number counts), the channel's own lines left out.
export function pollTally(poll: LivePoll, chat: readonly LiveChatMessage[]): number[] {
  const last = new Map<string, number>()
  for (const m of chat) {
    if (m.at < poll.startedAt || m.mine) continue
    const hit = /^\s*#?([1-9])\s*[.!]?\s*$/.exec(m.text)
    if (!hit) continue
    const n = Number(hit[1])
    if (n >= 1 && n <= poll.options.length) last.set(m.author, n - 1)
  }
  const counts = poll.options.map(() => 0)
  for (const i of last.values()) counts[i]++
  return counts
}

export const pollVotesWords = (counts: readonly number[]): string => {
  const total = counts.reduce((a, b) => a + b, 0)
  return `${total} vote${total === 1 ? '' : 's'}`
}

export function pollResultText(poll: LivePoll, counts: readonly number[]): string {
  const total = counts.reduce((a, b) => a + b, 0)
  if (!total) return fit(`📊 Poll closed: ${poll.question} No votes this time.`, POLL_CHAT_MAX)
  const parts = poll.options.map((o, i) => `${o} ${counts[i]}`).join(', ')
  return fit(`📊 Poll result: ${poll.question} ${parts}.`, POLL_CHAT_MAX)
}
