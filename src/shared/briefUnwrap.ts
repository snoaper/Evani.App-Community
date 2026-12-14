// A fresh worker's prompt (handover or worker switch) holds "The original task, word for word:" and
// then the previous worker's whole prompt, which after a second handover is itself a handover prompt.
// Each handover would nest one more level (every old note, thread link, timing and progress line
// repeated). unwrapBrief() digs out the true original brief, so the new prompt holds it once.
//
// Since 2026-11-09 the root brief is kept on the task record when each worker starts (rootBrief.ts,
// taskBriefs.ts), so carry-ons read it from there; this unwrapping is the fallback for workers started
// before that, and for a carry-on whose record is missing. It is tolerant of what orchestrators add
// around a carry-on (the "Evani.App 2026-11-09" Evani.Dev case: a "Claude bundle usage now" line and a
// "Note from the orchestrator" after the quoted block, a Topic line or <continue> tags around it), and
// bounded: only the newest MAX_LINKS thread-link lines are carried.
// Pure: tests/briefUnwrap.test.mjs, tests/handoverRootBrief.test.mjs. Used by leanCore.handoverBrief,
// workerSwitch.switchBrief, pausedWorkersCore.continuationPrompt and taskBriefs.ownWords.

const OPEN_LINE = 'The original task, word for word:'
const OPEN = `${OPEN_LINE}\n"""\n`
const QUOTES = '"""'
// What a handover prompt starts with (leanCore, workerSwitch with a note, workerSwitch without, pausedWorkersCore).
const INTRO = /^(?:You are taking over a task|The user switched this job \()/
// Lines an orchestrator (or Evani.App) may put before a carry-on's intro: blank lines, the <continue> tags it was
// told to strip, a "Topic:" / "Task:" line, a thread link. Anything else in front means the text quotes a carry-on.
const PREFACE = [/^\s*$/, /^<\/?continue\b[^>]*>\s*$/i, /^(?:Topic|Task|Job):\s.{0,300}$/, /^(?:VibeDeck|Evani\.App) thread link: previous_id="/]
const MAX_PREFACE = 6
// The paragraphs Evani.App adds after the quoted block: thread link, timing, progress bar. None holds quotes.
const TAIL = [/^(?:VibeDeck|Evani\.App) thread link: previous_id="/, /^Timing of the previous worker's run/, /^Your progress bar carries over from the worker before you/]
const UNAVAILABLE = "The original task's full text isn't available here"
// How many thread-link lines a carry-on carries (newest last): the newest names the worker it continues; the
// older ones only help when that run has aged out of the list (threadChain.ts pickPredecessor).
export const MAX_LINKS = 3

// The text from a carry-on's intro on (its preface lines and <continue> tags taken off), or null when it isn't one.
// `links`: thread-link lines found in the preface.
export function carryOnBody(text: string): { body: string; links: string[] } | null {
  const lines = text.split('\n')
  const links: string[] = []
  for (let i = 0; i < Math.min(lines.length, MAX_PREFACE + 1); i++) {
    const line = lines[i].trim()
    if (INTRO.test(line)) return { body: lines.slice(i).join('\n').replace(/\n\s*<\/continue>\s*$/i, ''), links }
    if (!PREFACE.some((re) => re.test(line))) return null
    if (TAIL[0].test(line)) links.push(line)
  }
  return null
}

// Does the text start (after a short preface) as one of Evani.App's carry-on prompts?
export const isCarryOnPrompt = (text: string | null | undefined): boolean => !!text && carryOnBody(String(text)) !== null

// Where the block opened at `start` (just after its opening quotes) closes: the index of the newline before its
// closing quotes, or -1. Nested carry-on blocks inside are skipped whole. A closing-quotes line is "strong" when
// what follows it is the end or one of Evani.App's tail paragraphs; a brief's own quoted lines are passed over
// by taking the strong close that balances first, else (an odd brief) any balancing close.
function closeOf(text: string, start: number, strongOnly: boolean): number {
  let depth = 1
  let at = start
  while (at <= text.length) {
    const nl = text.indexOf('\n', at)
    const end = nl < 0 ? text.length : nl
    const line = text.slice(at, end)
    if (line === OPEN_LINE && text.startsWith(`\n${QUOTES}\n`, end)) {
      depth++
      at = end + QUOTES.length + 2
      continue
    }
    if (line === QUOTES) {
      const after = text.slice(end).replace(/^\n+/, '')
      const strong = after === '' || TAIL.some((re) => re.test(after))
      if (strong || !strongOnly) {
        depth--
        if (depth === 0) return at - 1
      }
    }
    if (nl < 0) break
    at = nl + 1
  }
  return -1
}

// One level: the text inside the first original-task block, or null when the text isn't a well-formed handover prompt.
function innerOf(text: string): { inner: string; links: string[] } | null {
  const open = text.indexOf(OPEN)
  if (open < 0) return null
  const start = open + OPEN.length
  const close = [closeOf(text, start, true), closeOf(text, start, false)].find((c) => c >= start - 1) ?? -1
  if (close < 0) return null
  const tail = text.slice(close + 1 + QUOTES.length)
  if (tail.length && !/^\s/.test(tail)) return null // something glued to the closing quotes: not ours
  // Whatever an orchestrator added after the block belonged to that level's prompt only: dropped, links kept.
  return { inner: text.slice(start, Math.max(start, close)), links: linkLines(tail) }
}

// Every "Evani.App thread link: previous_id=…" line (the older "VibeDeck" spelling too) in a text.
const linkLines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter((l) => TAIL[0].test(l))

// Same lines once each, in order, the last occurrence kept (so the newest stays last); at most MAX_LINKS, the newest.
export const dedupeLinks = (lines: readonly string[]): string[] => lines.filter((l, i) => lines.lastIndexOf(l) === i).slice(-MAX_LINKS)

// The orchestrator's first brief, plus the newest thread-link lines the wrapping levels carried (oldest first):
// the chain of earlier runs is read from them (threadChain.ts). The text comes back unchanged (no links) when it
// isn't a (balanced) handover prompt. A handover prompt that never had the original text gives '' (nothing to carry).
export function unwrapParts(text: string): { brief: string; links: string[] } {
  let cur = text
  const found: string[][] = []
  for (let depth = 0; depth < 100; depth++) {
    const body = carryOnBody(cur)
    if (!body) break
    const level = innerOf(body.body)
    if (level === null) {
      if (body.body.includes(UNAVAILABLE) && !body.body.includes(OPEN)) {
        found.push([...body.links, ...linkLines(body.body)])
        cur = ''
      }
      break
    }
    found.push([...body.links, ...level.links])
    cur = level.inner
  }
  return { brief: cur, links: dedupeLinks(found.reverse().flat()) }
}

export const unwrapBrief = (text: string): string => unwrapParts(text).brief
