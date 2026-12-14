// A thread's report (Markdown) for the Threads row: its opening part while
// collapsed ("Show more" shows it all). The cut falls at a paragraph or line
// break if there's one near the end, else after a sentence, else between
// words, never mid-word and never inside a code block. Plain logic, no imports
// (tests/reportPreview.test.mjs).

const FENCE = /^\s*(```|~~~)/

// The text with no code block left open: cut before an unclosed fence.
function outsideFence(text: string): string {
  let open = -1
  let pos = 0
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) open = open < 0 ? pos : -1
    pos += line.length + 1
  }
  return open < 0 ? text : text.slice(0, open)
}

// Drop a half word at the end (text that was cut off elsewhere).
export function trimCutWord(text: string): string {
  const t = text.trimEnd()
  const space = t.search(/\s\S*$/)
  return space > 0 ? `${t.slice(0, space).trimEnd()}…` : t
}

export function reportPreview(raw: string, options: { max?: number; truncated?: boolean } = {}): { text: string; cut: boolean; full: string } {
  const max = options.max ?? 700
  // The text itself was cut short (e.g. the run keeps only its first 2000 characters).
  const full = options.truncated ? trimCutWord(raw.trim()) : raw.trim()
  // A little over is fine: not worth a "Show more".
  if (full.length <= max * 1.3) return { text: full, cut: false, full }
  const head = full.slice(0, max)
  const floor = max * 0.4
  let end = head.lastIndexOf('\n\n')
  let ellipsis = false
  if (end < floor) end = head.lastIndexOf('\n')
  if (end < floor) {
    const sentence = [...head.matchAll(/[.!?](?=\s)/g)].pop()
    end = sentence && sentence.index! + 1 >= floor ? sentence.index! + 1 : -1
    ellipsis = true
  }
  if (end < floor) {
    end = head.search(/\s\S*$/)
    if (end <= 0) end = max
  }
  let text = outsideFence(full.slice(0, end)).trimEnd()
  if (!text) text = trimCutWord(head)
  else if (ellipsis && !/[.!?…]$/.test(text)) text = `${text}…`
  return { text, cut: true, full }
}
