// Each Evani Bible rule's words, for one project (piece 2 of the one-rulebook work; since piece 4 every rule's words live in
// src/shared/bible/): a rule the rulebook renders gets its rendered words (the caller's rule texts, orchestrator.ts
// workerRuleWords and orchestratorRuleTexts, plus an OpenAI helper's own); any other rule whose source is a string constant
// is read from that module here. Rules built by a function for each project, or kept in the repository's docs, have no
// words here: rules_read gives their summary. Used by rules_read (rulesReadTool.ts) and by the rule ids shown in prompts
// (tagRuleIds). tests/rulesRead.test.mjs checks every string-constant source is reachable from this list.
// No Electron: only the shared modules and the main side's pure *Core files, so orchestrator.ts can import it without a cycle.

import { BIBLE, type BibleEntry } from '../shared/bible/index'
import type { BibleWords } from '../shared/bible/lookup'
import type { Project } from '../shared/types'
import * as bible_cards from '../shared/bible/cards'
import * as bible_codex from '../shared/bible/codex'
import * as bible_merging from '../shared/bible/merging'
import * as bible_orchestration from '../shared/bible/orchestration'
import * as bible_owner from '../shared/bible/owner'
import * as bible_reports from '../shared/bible/reports'
import * as bible_repo from '../shared/bible/repo'
import * as bible_safety from '../shared/bible/safety'
import * as bible_stages from '../shared/bible/stages'
import * as bible_tess from '../shared/bible/tess'
import * as bible_tools from '../shared/bible/tools'
import * as bible_work from '../shared/bible/work'

/** The modules whose exported string constants are Bible rule words, by their path from the repository root. */
export const BIBLE_SOURCE_MODULES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'src/shared/bible/cards.ts': bible_cards,
  'src/shared/bible/codex.ts': bible_codex,
  'src/shared/bible/merging.ts': bible_merging,
  'src/shared/bible/orchestration.ts': bible_orchestration,
  'src/shared/bible/owner.ts': bible_owner,
  'src/shared/bible/reports.ts': bible_reports,
  'src/shared/bible/repo.ts': bible_repo,
  'src/shared/bible/safety.ts': bible_safety,
  'src/shared/bible/stages.ts': bible_stages,
  'src/shared/bible/tess.ts': bible_tess,
  'src/shared/bible/tools.ts': bible_tools,
  'src/shared/bible/work.ts': bible_work
}

/** A string constant a Bible entry points at, if it is one ("file#symbol" in `extra` first: words only the caller has). */
export function sourceWords(e: BibleEntry, extra: Readonly<Record<string, string>> = {}): string | undefined {
  const sym = e.source.symbol
  if (!sym) return undefined
  const own = extra[`${e.source.file}#${sym}`]
  if (own !== undefined) return own
  const v = BIBLE_SOURCE_MODULES[e.source.file]?.[sym]
  return typeof v === 'string' ? v : undefined
}

/**
 * Every rule's words: the rendered rule text for its rulebook id (from `texts`, the caller's rule texts by text id), else its
 * own words in the Bible (piece 3 on), else the string constant it points at. `extra`: constants only the caller can reach ("src/main/orchestrator.ts#READY_CARD_REPLY_NOTE").
 */
export function bibleWords(texts: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>> = {}): BibleWords {
  const out: Record<string, string | undefined> = {}
  for (const e of BIBLE) {
    const t = e.rulebookId ? texts[e.rulebookId] : undefined
    // A session-only rule the session doesn't get (SAFE-17 under the owner's "Never") has no words for it.
    out[e.id] = e.sessionOnly && e.rulebookId && e.rulebookId in texts ? (t?.trim() ? t : undefined) : (t?.trim() ? t : undefined) ?? e.text ?? sourceWords(e, extra)
  }
  return out
}

// An OpenAI helper's own rule texts (its limits, its waiting ask notes), registered by codexSharedTools.ts at start (it
// imports orchestrator.ts, so orchestrator.ts can't import it): rules_read gives every engine's rules to every engine.
let codexTexts: ((project: Project) => Readonly<Record<string, string>>) | null = null
export function setCodexBibleTexts(fn: ((project: Project) => Readonly<Record<string, string>>) | null): void {
  codexTexts = fn
}
export function codexBibleTexts(project: Project): Readonly<Record<string, string>> {
  try {
    return codexTexts?.(project) ?? {}
  } catch {
    return {}
  }
}
