// The Evani Bible's details just in time (piece 5): which rules' full words a step brings, once per rule and session
// (src/shared/bible/details.ts has the triggers). workHabitsHook.ts calls it on every PreToolUse, for the orchestrator and
// every helper alike. The words are the project's own (orchestrator.ts projectBibleWords, registered at load so this file
// needs no import of orchestrator.ts). Never blocks or refuses a step: at worst it adds nothing.

import { BIBLE } from '../shared/bible/index'
import { detailIds, detailNote, type DetailRole } from '../shared/bible/details'

type WordsOf = (projectId: string) => Readonly<Record<string, string | undefined>>
let wordsOf: WordsOf | null = null
/** orchestrator.ts registers how a project's rule words are made. */
export function setBibleDetailWords(fn: WordsOf | null): void {
  wordsOf = fn
}

const TITLES: Record<string, string> = Object.fromEntries(BIBLE.map((e) => [e.id, e.title]))
const SEEN_MAX = 500 // sessions remembered (oldest dropped first)
const seen = new Map<string, Set<string>>()

/** The detail note for one step, or '' (nothing new for this session). `session`: the session and, for a helper, its agent id. */
export function bibleDetailFor(projectId: string | undefined, input: any): string {
  try {
    if (!projectId || !wordsOf) return ''
    const agent = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : ''
    const role: DetailRole = agent ? 'helper' : 'orchestrator'
    const ids = detailIds(String(input?.tool_name ?? ''), input?.tool_input, role)
    if (!ids.length) return ''
    const key = `${projectId}\n${String(input?.session_id ?? '')}\n${agent}`
    let got = seen.get(key)
    if (!got) {
      got = new Set()
      seen.set(key, got)
      if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string)
    }
    const fresh = ids.filter((id) => !got!.has(id))
    if (!fresh.length) return ''
    const words = wordsOf(projectId)
    const note = detailNote(fresh, words, TITLES)
    for (const id of fresh) got.add(id)
    return note
  } catch {
    return ''
  }
}

/** For tests: forget which details each session has had. */
export function resetBibleDetails(): void {
  seen.clear()
}
