// The Evani Bible at run time (piece 2 of the one-rulebook work): the rules_read tool's answers, and the rule ids shown in
// prompts. Pure (no Electron, no node): the main side passes each rule's words (src/main/bibleWords.ts), so the words stay
// where they live and this file only looks them up and labels them.
//   - rulesReadAnswer: rules_read's answer for an id ("ASK-01"), a section (a topic id or title), or neither (the index).
//     Every engine gets the tool the same way: Claude's `vibedeck` server, Codex's tools endpoint and a local model's smaller
//     set are all built from the one definition (src/main/rulesReadTool.ts).
//   - tagRuleIds: puts a rule's id in brackets after the first place its words appear in a prompt, e.g. "… (ASK-01)", so a
//     helper can look the rule up. Once per rule and idempotent (a prompt tagged twice is the same).

import { BIBLE, AUDIENCE_LABEL, TOPICS, type BibleEntry } from './index'

export const RULES_READ_TOOL_NAME = 'rules_read'
export const RULES_READ_TOOL_FULL_NAME = `mcp__vibedeck__${RULES_READ_TOOL_NAME}`

export const RULES_READ_DESCRIPTION =
  'Read a rule of the Evani Bible (Evani.App’s one rulebook) in full. Your instructions show a rule’s id in brackets, e.g. (ASK-01): ' +
  'pass it as id to get the whole rule, who it is for and who ruled it. section: a topic (owner, safety, cards, merging, work, reports, stages, tools, orchestration, codex, tess, repo) for every rule in it. ' +
  'Neither: the list of topics and rule ids. Read only, no card.'

/** Each rule's words for this caller (by Bible id); a rule with none falls back to its summary. */
export type BibleWords = Readonly<Record<string, string | undefined>>

const ID_RE = /^[A-Z]+-\d{2}$/

function ruleBlock(e: BibleEntry, words: BibleWords): string {
  const text = words[e.id]?.trim()
  const who = e.audiences.map((a) => AUDIENCE_LABEL[a]).join(', ')
  return [
    `${e.id}: ${e.title}`,
    text || `${e.summary} (Its full words are built for each project or kept in the repository’s own docs: ${e.source.file}.)`,
    `Who gets it: ${who}. Ruled by: ${e.origin}.${e.partOf ? ` Part of ${e.partOf}.` : ''}`
  ].join('\n')
}

function index(): string {
  const lines = ['The Evani Bible: call rules_read with an id for a rule in full, or with a section for all its rules.']
  for (const t of TOPICS) {
    const es = BIBLE.filter((e) => e.topic === t.id)
    if (!es.length) continue
    lines.push('', `${t.id}: ${t.title} (${t.about})`, ...es.map((e) => `- ${e.id}: ${e.title}`))
  }
  return lines.join('\n')
}

/** rules_read's answer. `isError` when the id or section is unknown, with what to pass instead. */
export function rulesReadAnswer(input: { id?: unknown; section?: unknown }, words: BibleWords): { text: string; isError?: true } {
  const id = typeof input?.id === 'string' ? input.id.trim().replace(/^\(|\)$/g, '').toUpperCase() : ''
  const section = typeof input?.section === 'string' ? input.section.trim().toLowerCase() : ''
  if (id) {
    const e = BIBLE.find((x) => x.id === id)
    if (e) return { text: ruleBlock(e, words) }
    const why = ID_RE.test(id) ? `There is no rule ${id} in the Evani Bible.` : `“${String(input.id).slice(0, 40)}” is not a rule id: ids look like ASK-01.`
    return { text: `${why} Call rules_read with no id for the list of rules.`, isError: true }
  }
  if (section) {
    const t = TOPICS.find((x) => x.id === section || x.title.toLowerCase() === section)
    if (!t) return { text: `There is no section “${String(input.section).slice(0, 40)}”. The sections are: ${TOPICS.map((x) => x.id).join(', ')}.`, isError: true }
    const es = BIBLE.filter((e) => e.topic === t.id)
    if (!es.length) return { text: `The section ${t.id} (${t.title}) has no rules yet.` }
    return { text: [`${t.title}: ${t.about}`, ...es.map((e) => ruleBlock(e, words))].join('\n\n') }
  }
  return { text: index() }
}

// ---- Rule ids in prompts ----

/**
 * The prompt with each rule's id in brackets after the first place its words appear ("… (ASK-01)"). Longer texts are matched
 * first and a shorter text inside one already matched is not tagged again; rules that share the very same words are tagged
 * together ("(DEL-01, ASK-02)"); a part of another rule (partOf) is left to that rule; a rule whose id the prompt already shows as a tag
 * is skipped, so tagging twice changes nothing. `present`: how the engine shows the words (Codex's tool names), if not as-is.
 */
export function tagRuleIds(prompt: string, words: BibleWords, present: (s: string) => string = (s) => s): string {
  if (!prompt) return prompt
  const byText = new Map<string, string[]>()
  for (const e of BIBLE) {
    if (e.partOf) continue
    const t = words[e.id]?.trim()
    if (!t || t.length < 24) continue
    const shown = present(t)
    byText.set(shown, [...(byText.get(shown) ?? []), e.id])
  }
  const claimed: [number, number][] = []
  const inserts: { at: number; tag: string }[] = []
  for (const [text, ids] of [...byText].sort((a, b) => b[0].length - a[0].length)) {
    // A rule already shown still claims its words, so a shorter rule inside them stays untagged on a second pass too.
    // Only a tag counts as shown: a pointer elsewhere in the prompt ("see ASK-01") does not.
    const fresh = ids.filter((id) => !new RegExp(`\\((?:[A-Z]+-\\d{2}, )*${id}(?:, [A-Z]+-\\d{2})*\\)`).test(prompt))
    let from = 0
    for (;;) {
      const at = prompt.indexOf(text, from)
      if (at < 0) break
      const end = at + text.length
      if (!claimed.some(([s, e]) => at < e && end > s)) {
        claimed.push([at, end])
        if (fresh.length) inserts.push({ at: end, tag: ` (${fresh.join(', ')})` })
        break
      }
      from = at + 1
    }
  }
  let out = prompt
  for (const { at, tag } of inserts.sort((a, b) => b.at - a.at)) out = out.slice(0, at) + tag + out.slice(at)
  return out
}

/** The prompt without the rule ids tagRuleIds added (for comparing texts word for word, e.g. the rulebook's shadow). */
export function untagRuleIds(prompt: string): string {
  return prompt.replace(/ \((?:[A-Z]+-\d{2})(?:, [A-Z]+-\d{2})*\)/g, '')
}
