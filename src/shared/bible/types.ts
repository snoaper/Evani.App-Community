// The Evani Bible: the shape of one rule entry (piece 1 of the one-rulebook work).
//
// The Bible is the one index of every rule an agent is given: what it is called, who gets it, which ability it needs,
// where its words live today, who ruled it and what enforces it. It holds NO rule text yet: each entry points at the
// exported constant or function that still owns the words, so the words are always read from the real source.
// Pure data: no Electron, no node, no imports from main/. Layout borrowed from Ruler (intellectronica/ruler, MIT):
// one rules folder, one file per topic, a small index. Report: `npm run bible:report` (docs/evani-bible.md).

/** Who is given a rule. */
export type BibleAudience = 'helper' | 'orchestrator' | 'codex-helper' | 'reviewer' | 'tess' | 'repo-developers'

export const AUDIENCES: readonly BibleAudience[] = ['helper', 'orchestrator', 'codex-helper', 'reviewer', 'tess', 'repo-developers']

export const AUDIENCE_LABEL: Record<BibleAudience, string> = {
  helper: 'Helper (Claude)',
  orchestrator: 'Orchestrator',
  'codex-helper': 'Codex helper',
  reviewer: 'Reviewer',
  tess: 'Tess',
  'repo-developers': 'Repo developers'
}

/** The topics, in the order the report shows them. */
export type BibleTopic = 'owner' | 'safety' | 'cards' | 'merging' | 'work' | 'reports' | 'stages' | 'tools' | 'orchestration' | 'codex' | 'tess' | 'repo'

export const TOPICS: readonly { id: BibleTopic; title: string; about: string }[] = [
  { id: 'owner', title: 'The owner’s word', about: 'Who decides, the app’s name, the safety guide, the folder a helper may touch.' },
  { id: 'safety', title: 'Safety and limits', about: 'Deleting, real mouse and keyboard, computer budget, disk, sandbox limits, Chrome and desktop apps.' },
  { id: 'cards', title: 'Asking and cards', about: 'How a helper asks the user, the orchestrator and other helpers; decision cards; keys.' },
  { id: 'merging', title: 'Merging and checks', about: 'Merge as soon as the checks pass; which tests a helper runs.' },
  { id: 'work', title: 'How to work', about: 'Habits, plans, fix-don’t-ask, layout widths, fast delivery.' },
  { id: 'reports', title: 'Reports', about: 'What a finished helper hands back, and to whom.' },
  { id: 'stages', title: 'Stages, concepts and reviews', about: 'The per-prompt stage note, concept review, QQloop.' },
  { id: 'tools', title: 'Tools a helper may use', about: 'Mail, the Evani library, games, tabs, local tools, Evani Cloud.' },
  { id: 'orchestration', title: 'Running the helpers', about: 'What only the orchestrator is told: delegating, threads, repairs, goals.' },
  { id: 'codex', title: 'OpenAI (Codex) helpers', about: 'Rules that exist because Codex works differently from Claude.' },
  { id: 'tess', title: 'Tess', about: 'The voice assistant’s own rules.' },
  { id: 'repo', title: 'Working on this repository', about: 'Rules for anyone changing Evani.App’s code (CLAUDE.md today).' }
]

/** A place in the code or the docs. `symbol`: an exported (or file-level) name declared in that file; `anchor`: a phrase that must appear in a non-code file. */
export interface BibleRef {
  file: string // from the repository root, forward slashes
  symbol?: string
  anchor?: string
}

export interface BibleEntry {
  /** Stable and unique, TOPIC-NN. Other places say "see ASK-01"; never reuse an id. */
  id: string
  topic: BibleTopic
  title: string
  /** One plain sentence: what the rule says. */
  summary: string
  /**
   * The rule's core line (piece 5): 15–25 words, the part every prompt carries; the rule's words are its detail, which reaches
   * an agent just in time (the step hooks, bible/details.ts) or through rules_read. {placeholders} are filled per session
   * (bible/render.ts CORE_FIELDS). A rule with no core line is carried in full (its words are short, the owner's own, or data).
   */
  core?: string
  audiences: readonly BibleAudience[]
  /** Ability switches from rulebook.ts NEEDS ('evaniTools', 'no-steer', …): the rule is left out when the session lacks one. */
  needs: readonly string[]
  /** Where its words live today. */
  source: BibleRef
  /** The rule's own words, when they live in the Bible itself (piece 3 on): the one copy every prompt renders. */
  text?: string
  /** The rulebook.ts rule id (or orchestrator rule id) whose rendered words are this rule's, when it has one. */
  rulebookId?: string
  /**
   * Its words reach a session only as that session's own rendered rule (rulebookId): when the session's rule is empty, the
   * rule is left out of its details instead of falling back to `text` (SAFE-17: the owner's "Never" leaves it out).
   */
  sessionOnly?: boolean
  /** This entry is a part of another entry's text (the ruling is a sentence inside it): its words are not counted twice. */
  partOf?: string
  /** Who ruled it, and when: "owner, 31 Oct", "safety guide", "design audit". */
  origin: string
  /** The code that enforces it, if any (a gate, a guard, a check). */
  enforcedBy: readonly BibleRef[]
  /** Other places that still say something different (to settle in a later piece). */
  conflicts?: readonly string[]
}

// Topic arrays are built inside pure initializers. Keep them data-only so
// a renderer importing one label can omit the unused reference catalogue.
// The full index and engines that use a topic still receive its entire array.
/** Shorthand used by the topic files. */
export function entry(e: Omit<BibleEntry, 'needs' | 'enforcedBy'> & { needs?: readonly string[]; enforcedBy?: readonly BibleRef[] }): BibleEntry {
  return { ...e, needs: e.needs ?? [], enforcedBy: e.enforcedBy ?? [] }
}

/** A reference written as 'src/shared/x.ts#NAME'. */
export function ref(s: string): BibleRef {
  const [file, symbol] = s.split('#')
  return symbol ? { file, symbol } : { file }
}
/** A reference to a phrase in a document. */
export function doc(file: string, anchor: string): BibleRef {
  return { file, anchor }
}
