// Project sync: keys and passwords are taken out of the texts that travel as messages (an answer, a helper's
// report, a prompt's copy in the log), when this PC writes them and again when it takes them from another PC
// (docs/sync-with.md section 2; the Evani Bible's SAFE-41).
//
// Who looks for them (review 4, SF-2): never Evani.App's own process. Text from another PC can be written so that
// the patterns take long over it (up to 318 ms for 60,000 characters, measured, and a PC may send megabytes at a
// time), and a pattern that runs in Evani.App's process stops the whole app while it runs. So every text is handed
// to the reader (syncReaderCore.ts sharedTextReader, a process of its own with a time limit), which answers where
// to cut and under which rule's name; this file checks that answer and cuts. Electron-free;
// tests/syncReader.test.mjs.
//
// Whatever goes wrong (the reader is too slow, ends, can't start, answers something that is no list of cuts), the
// text doesn't travel: a note stands in for all of it (`unchecked`). Nothing here ever runs a pattern over a text.

import { applyCuts, removedMark, type TextCut } from '../shared/projectSync'
import { sharedTextReader, type ReadAnswer, type Reader } from './syncReaderCore'

export interface Redacted {
  text: string
  rules: string[] // what was found: rule names, never values; ['unchecked'] when the text couldn't be checked
}

export interface Redactor {
  one(text: string): Promise<Redacted>
  // Several texts, within a time budget for all of them: what isn't checked when it is used up becomes the note.
  // Answers a lookup from a text to what may travel in its place; a text it was never given gets the note too.
  many(texts: readonly string[], o?: { budgetMs?: number }): Promise<(text: string) => string>
}

export const UNCHECKED_RULE = 'unchecked'
export const uncheckedText = (): string => removedMark(UNCHECKED_RULE)
const unchecked = (): Redacted => ({ text: uncheckedText(), rules: [UNCHECKED_RULE] })

// The shortest text any rule can find something in: a name, a sign and a value of six characters. A shorter one
// ("Done.", "Helper") holds nothing to take out and isn't sent to the reader.
export const SHORTEST_FINDING = 8
const RULE = /^[a-z][a-z-]{1,40}$/
const MAX_CUTS = 400

// The reader's answer, taken only in the one form it may have: cuts in rising order inside the text, each under a
// rule's name. null: it is no such answer.
export function checkedCuts(a: ReadAnswer, chars: number): { cuts: TextCut[]; rules: string[]; whole: string | null } | null {
  const rule = (v: unknown): v is string => typeof v === 'string' && RULE.test(v)
  if (a.redact !== 1 || !Array.isArray(a.cuts) || !Array.isArray(a.rules) || a.cuts.length > MAX_CUTS || a.rules.length > 64) return null
  if (!(a.whole === null || rule(a.whole)) || !a.rules.every(rule)) return null
  const cuts: TextCut[] = []
  let at = 0
  for (const c of a.cuts) {
    if (!Array.isArray(c) || c.length !== 3) return null
    const [start, end, name] = c as unknown[]
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !rule(name)) return null
    if ((start as number) < at || (end as number) <= (start as number) || (end as number) > chars) return null
    cuts.push([start as number, end as number, name])
    at = end as number
  }
  // Cuts name their rules, and a text that holds a finding says so: an answer that cuts without a rule is none.
  if (cuts.length && !a.rules.length) return null
  return { cuts, rules: a.rules as string[], whole: a.whole as string | null }
}

// `reader`: the process that reads (the app's own one for texts when left out).
export function createRedactor(reader: () => Reader = sharedTextReader): Redactor {
  async function one(raw: string): Promise<Redacted> {
    const typed = String(raw ?? '')
    if (typed.length < SHORTEST_FINDING) return { text: typed, rules: [] }
    try {
      // The reader counts places in the text as its bytes spell it: the cuts are made in that very text (the same
      // one unless it holds half of a two-part character, which no message carries as it is anyway).
      const bytes = Buffer.from(typed, 'utf8')
      const text = bytes.toString('utf8')
      const r = await reader().read(bytes, { bare: true, text: true, redact: true })
      if (!r.ok) return unchecked()
      const found = checkedCuts(r.answer, text.length)
      if (!found) return unchecked()
      if (found.whole) return { text: removedMark(found.whole), rules: found.rules.includes(found.whole) ? found.rules : [...found.rules, found.whole] }
      return { text: applyCuts(text, found.cuts), rules: found.rules }
    } catch {
      return unchecked()
    }
  }

  async function many(texts: readonly string[], o: { budgetMs?: number } = {}): Promise<(text: string) => string> {
    const out = new Map<string, string>()
    const until = performance.now() + (o.budgetMs ?? 3000)
    for (const t of new Set(texts)) out.set(t, performance.now() > until ? uncheckedText() : (await one(t)).text)
    return (text) => out.get(text) ?? uncheckedText()
  }

  return { one, many }
}
