// The Evani Bible: the one index of every rule (piece 1). One file per topic, joined here in a fixed order.
// The index and its checks are pure (no Electron, no node). Checks that need files (every source exists, every
// symbol is declared there) live in tests/evaniBible.test.mjs; the report is made by scripts/bible-report.mjs.
// Prior art: Ruler (intellectronica/ruler, MIT) for the layout; see THIRD_PARTY_NOTICES.md.

import { HELPER_RULES, NEEDS, ORCHESTRATOR_RULES } from '../rulebook'
import { CARDS_ENTRIES } from './cards'
import { CODEX_ENTRIES } from './codex'
import { MERGING_ENTRIES } from './merging'
import { ORCHESTRATION_ENTRIES } from './orchestration'
import { OWNER_ENTRIES } from './owner'
import { REPO_ENTRIES } from './repo'
import { REPORTS_ENTRIES } from './reports'
import { SAFETY_ENTRIES } from './safety'
import { STAGES_ENTRIES } from './stages'
import { TESS_ENTRIES } from './tess'
import { TOOLS_ENTRIES } from './tools'
import { AUDIENCES, TOPICS, type BibleEntry, type BibleRef } from './types'
import { WORK_ENTRIES } from './work'

export * from './types'

/** Every entry, in the report’s order: by topic, then by id within the topic’s files. */
export const BIBLE: readonly BibleEntry[] = (() => {
  const all = [...OWNER_ENTRIES, ...SAFETY_ENTRIES, ...CARDS_ENTRIES, ...MERGING_ENTRIES, ...WORK_ENTRIES, ...REPORTS_ENTRIES, ...STAGES_ENTRIES, ...TOOLS_ENTRIES, ...ORCHESTRATION_ENTRIES, ...CODEX_ENTRIES, ...TESS_ENTRIES, ...REPO_ENTRIES]
  const order = new Map(TOPICS.map((t, i) => [t.id, i]))
  return all.map((e, i) => ({ e, i })).sort((a, b) => (order.get(a.e.topic)! - order.get(b.e.topic)!) || a.i - b.i).map((x) => x.e)
})()

/** Ids used by more than one entry, each with the titles of all its entries (empty when sound). */
export function duplicateIds(list: readonly BibleEntry[] = BIBLE): { id: string; titles: string[] }[] {
  const by = new Map<string, string[]>()
  for (const e of list) by.set(e.id, [...(by.get(e.id) ?? []), e.title])
  return [...by].filter(([, t]) => t.length > 1).map(([id, titles]) => ({ id, titles }))
}

const underTest = typeof process !== 'undefined' && !!(process.env?.NODE_TEST_CONTEXT || process.env?.NODE_ENV === 'test')

export const bibleById = (id: string): BibleEntry | undefined => {
  if (underTest) {
    const d = duplicateIds().find((x) => x.id === id)
    if (d) throw new Error(`Bible id ${id} is used by ${d.titles.length} entries: ${d.titles.map((t) => `“${t}”`).join(' and ')}. Give one a free id.`)
  }
  return BIBLE.find((e) => e.id === id)
}

/** Every place an entry points at (its source, then what enforces it). */
export const refsOf = (e: BibleEntry): BibleRef[] => [e.source, ...e.enforcedBy]

/** Problems that need no files: duplicate ids, unknown topics, abilities, audiences and rulebook ids. Empty when sound. */
export function bibleProblems(list: readonly BibleEntry[] = BIBLE): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  const topics = new Set(TOPICS.map((t) => t.id))
  const audiences = new Set<string>(AUDIENCES)
  const ids = new Set(list.map((e) => e.id))
  const rulebookIds = new Set<string>([...HELPER_RULES.map((r) => r.id), ...ORCHESTRATOR_RULES.map((r) => r.id)])
  for (const e of list) {
    if (!/^[A-Z]+-\d{2}$/.test(e.id)) problems.push(`${e.id}: an id looks like TOPIC-01`)
    if (seen.has(e.id)) problems.push(`${e.id}: the id is used twice (${duplicateIds(list).find((d) => d.id === e.id)?.titles.map((t) => `“${t}”`).join(' and ')})`)
    seen.add(e.id)
    if (!topics.has(e.topic)) problems.push(`${e.id}: unknown topic ${e.topic}`)
    if (!e.audiences.length) problems.push(`${e.id}: nobody gets it`)
    for (const a of e.audiences) if (!audiences.has(a)) problems.push(`${e.id}: unknown audience ${a}`)
    for (const n of e.needs) if (!(n in NEEDS)) problems.push(`${e.id}: unknown ability switch ${n}`)
    if (e.rulebookId && !rulebookIds.has(e.rulebookId) && !e.rulebookId.endsWith('-waits') && !e.rulebookId.endsWith('-no-steer') && !e.rulebookId.endsWith('-foreground') && !e.rulebookId.endsWith('-no-tools')) problems.push(`${e.id}: rulebook id ${e.rulebookId} is not in rulebook.ts`)
    if (e.partOf && !ids.has(e.partOf)) problems.push(`${e.id}: partOf ${e.partOf} is not an entry`)
    if (!e.origin.trim()) problems.push(`${e.id}: no origin`)
    if (!e.title.trim() || !e.summary.trim()) problems.push(`${e.id}: no title or summary`)
    for (const r of refsOf(e)) if (!r.file || r.file.includes('\\') || /^[a-z]:/i.test(r.file)) problems.push(`${e.id}: ${r.file}: a path from the repository root with forward slashes`)
    if (!e.source.symbol && !e.source.anchor && !/\.(ts|mjs)$/.test(e.source.file)) problems.push(`${e.id}: a document source needs an anchor phrase`)
  }
  return problems
}
