// Evani.commons: the words the owner sees on the Workshop are plain words or nothing (27 Nov 2026, Evani.Dev column 143:
// the helper host's answer to the tab's code, "It is working. Send again when its result comes (evani.on("agent")).",
// became the column's waiting reason and was drawn on the board). The helper host's answers name the tab's own calls
// (evani.on, evani.agents.stop, agents.send): they are for the tab's code, never the owner. Electron-free; the tab's view
// keeps the same test (resources/builtin-tabs/evani-commons/view/state.js CF.ownerWords).

// A call of the tab's bridge or of the helper host, as code names it. The owner's own words ("In evani.commons we have…")
// are not: only a call (a dot or a bracket after the name) or one of the bridge's routes counts.
export const DEV_WORDING_RE = /\bevani\.(?:on|off|agents|threads|commons\.[a-z]\w*)\s*[.(]|\b(?:evani\.)?agents\.(?:send|stop|start|list|status)\b|\bevani\/[a-z]+\/[a-z]/i

export function hasDevWording(words: unknown): boolean {
  return typeof words === 'string' && DEV_WORDING_RE.test(words)
}

// A sentence at a time: "It is working. Send again … (evani.on("agent"))." keeps "It is working.".
const sentencesOf = (s: string): string[] => s.split(/(?<=[.!?])\s+(?=[^\s])/)

// The words without the sentences that name the tab's code; `fallback` when nothing plain is left.
export function ownerLine(words: unknown, fallback = ''): string {
  if (typeof words !== 'string') return fallback
  if (!hasDevWording(words)) return words
  const kept = sentencesOf(words).filter((x) => !hasDevWording(x)).join(' ').trim()
  return kept || fallback
}

// The whole of the words, or `fallback` when any of them names the tab's code: for a reason that must read as one
// sentence (a wait, a block), where half of the host's sentence would mislead.
export function ownerWords(words: unknown, fallback: string): string {
  if (typeof words !== 'string' || words.trim() === '') return fallback
  return hasDevWording(words) ? fallback : words
}

// A wait's plain words by its reason, for a wait whose own words were for the tab's code.
const WAIT_PLAIN: Record<string, string> = {
  busy: 'Its helper is still at work on its last turn: this step starts by itself when that turn ends',
  queue: 'Waiting for a place: it starts by itself when one frees up',
  usage: 'Waiting for room in the Claude bundle: it starts by itself once there is room',
  held: 'Held: it carries on by itself when Hold all is lifted',
  offline: 'Waiting for this PC to be back online',
  server: 'Waiting for Evani.app to answer again',
  blocks: 'Waiting for the blocks it is built from',
  claim: 'Waiting: another place is working on this block',
  credit: 'Waiting for credit: its account’s allowance or credit limit is used up, and it starts by itself once that resets'
}
export function plainWaitWords(reason: unknown): string {
  return (typeof reason === 'string' && WAIT_PLAIN[reason]) || 'Waiting: it carries on by itself'
}
