// "Done means checked" (docs/addins-proposal.md, add-in 2): what the ready card
// says about a worker's checks, and the acceptance ticks its report ends with.
//
//   RunCheck        kept on the thread (AgentRun.check) when it finishes: did a
//                   check pass after its last edit, and how many check runs failed
//                   (the count "Right-size workers" uses). Worked out from its
//                   transcript by src/main/doneGateCore.ts.
//   acceptanceTicks the report's "Acceptance:" block: each criterion of the
//                   prompt engineer's brief, ticked met or not met, with evidence.
//   readyDoneCheck  what the ready card shows: "Not checked: <why>", and the ticks
//                   in plain words; when a description is missing or only technical,
//                   the brief's own criterion (never a placeholder sentence).
//   acceptanceProblems / acceptanceRestateText  the one send-back when a report's
//                   block is missing, short, or has lines without a description or
//                   evidence (src/main/acceptanceRestateCore.ts).
//
// Pure; the main process, the window and the tests share it (tests/doneGate.test.mjs).

import { isPlainText, jargonHits, sentencesOf } from './plainWords'

// Plain enough to say what the worker did: no files, paths, code or jargon ("I couldn't run the tests" is a
// statement here, not a request for the user to run them).
const plainStatement = (s: string) => jargonHits(s).every((h) => h.kind === 'tech-ask')

//   passed     a check passed after its last change
//   failing    its last check after its last change failed
//   unchecked  it changed files and no check ran after its last change
//   others     its last check failed only in files it didn't touch (someone else's)
//   none       it changed no files (nothing to check)
export type CheckState = 'passed' | 'failing' | 'unchecked' | 'others' | 'none'

export interface RunCheck {
  state: CheckState
  failed: number // check runs that failed during its run
  note?: string // plain words for the card: why it wasn't checked
}

// ---- Acceptance ticks ----

export interface AcceptanceTick {
  met: boolean
  text: string // the criterion (evidence stripped)
  evidence?: string
  ordinal?: number // explicit report index, never inferred from its place in the array
  // Outside this job (met is false): a "○ …" line, or a ✗ that says the failure is someone
  // else's ("not mine", "another worker's change"). A note on the card, never unfinished work.
  outside?: true
}

const HEAD = /^\s*(?:#+\s*)?(?:\*\*)?acceptance(?: criteria)?(?: check(?:ed)?)?(?:\*\*)?\s*:?\s*(?:\*\*)?\s*$/i
const MET = /^(?:✓|✔|☑|✅|\[x\]|met:|done:|yes:)\s*/i
const NOT_MET = /^(?:✗|✘|❌|☐|\[ \]|not met:|missing:|no:)\s*/i
// The third answer: not this worker's work. A plain "- " is a list bullet (stripped below), so
// the dash forms are the en and em dash only.
const OUTSIDE = /^(?:○|◯|⊘|–|—|n\/a:|not mine:|outside:|outside (?:this|my) job:|not my job:)\s*/i
// A ✗ whose own words put the failure on someone else's work (the reports behind "1 of 2 tasks
// confirmed — blocked": "✗ Everything green — sentMessageWorkers still fails; not mine").
const NOT_MINE = /\b(?:not mine|not my (?:work|job|task|change|changes|code|files?|area)|not (?:from|caused by) (?:me|my (?:work|changes?))|some(?:one|body) else'?s|(?<!\b(?:no|not|nor) )another (?:worker|helper|job|task|agent)'?s?|(?<!\b(?:no|not|nor|any) )other (?:workers|helpers|jobs|agents)'?|outside (?:my|this) (?:job|task|work|scope|brief))\b/i

// A ✗ whose own words say that part wasn't run (or was cut short or stopped) because it was told to: by the
// orchestrator, the user or its brief ("✗ Full npm test: cut short on the orchestrator's instruction", "✗ viewport
// matrix not run, as instructed"). A part skipped on someone's word is a note, never unfinished work (2026-10-30,
// threads a14950e35af1d0435 and a2d5d61d59b7b5097 read "partly delivered" for it). Its own checks still decide:
// a failing check over its own change still counts it (unmetTicks).
const SKIPPED_ON_WORD = /\b(?:not (?:re-?)?run|(?:didn'?t|did not|never) (?:re-?)?run|skipped|cut short|stopped|left out|not (?:started|finished|completed))\b[^\n]{0,120}?\b(?:orchestrator|as (?:told|asked|instructed|briefed)|(?:on|per|by) (?:the |your |its )?(?:instruction|word|request|brief)|(?:told|asked|instructed) (?:me |it )?(?:to|not to)|you (?:said|asked|told)|(?:the )?(?:owner|user) (?:said|asked|told))|\b(?:as (?:told|asked|instructed|briefed)|(?:on|per) (?:the |your )?(?:orchestrator'?s?|owner'?s?|user'?s?) (?:instruction|word|request))\b[^\n]{0,80}?\b(?:not (?:re-?)?run|skipped|cut short|stopped)\b/i

// The ticked criteria at the end of a report ("Acceptance:" then one per line), or [].
export function acceptanceTicks(report: string | null | undefined): AcceptanceTick[] {
  const lines = String(report ?? '').split(/\r?\n/)
  const start = lines.findIndex((l) => HEAD.test(l))
  if (start < 0) return []
  const out: AcceptanceTick[] = []
  for (const raw of lines.slice(start + 1)) {
    const listIndex = /^\s*(\d+)[.)]\s+/.exec(raw)
    const line = raw.trim().replace(/^[-*+]\s+|^\d+[.)]\s+/, '').replace(/\*\*|__/g, '')
    if (!line) {
      if (out.length) break
      continue
    }
    const met = MET.test(line)
    const not = !met && NOT_MET.test(line)
    const marked = !met && !not && OUTSIDE.test(line)
    if (!met && !not && !marked) {
      if (out.length) break // the block is over
      continue
    }
    let body = line.replace(met ? MET : not ? NOT_MET : OUTSIDE, '').trim()
    const outside = marked || (not && (NOT_MINE.test(body) || SKIPPED_ON_WORD.test(body)))
    // A report index is not a criterion. Consume it BEFORE separating evidence.
    const indexed = /^(?:check\s+|criterion\s+)?(\d+)(?:\s*[.)]?\s*[—–:-]\s*|[.)]\s+|\s*$)(.*)$/i.exec(body)
    const ordinal = indexed && listIndex && Number(indexed[1]) !== Number(listIndex[1])
      ? undefined // conflicting explicit indexes cannot safely reconstruct an old card
      : indexed ? Number(indexed[1]) : listIndex ? Number(listIndex[1]) : undefined
    if (indexed) body = indexed[2].trim()
    // "The Save button keeps the draft (evidence: …)", "… (unit test)." or "… — tested by …".
    // A full stop after the closing bracket still ends the evidence (the bug behind
    // "a plain description of check 1 is unavailable": "(unit test)." stayed in the text).
    const m = /^(.*?)(?:\s+[—–-]\s+|:\s+|\s*\((?=[^()]*\)[.;,!]?\s*$))(.*?)\)?[.;,!]?\s*$/.exec(body)
    const text = (m ? m[1] : body).replace(/[.;:,\s]+$/, '').trim()
    const evidence = m ? m[2].replace(/^evidence\s*:\s*/i, '').trim() : undefined
    out.push({ met, text, ...(evidence ? { evidence } : {}), ...(ordinal !== undefined ? { ordinal } : {}), ...(outside ? { outside: true as const } : {}) })
    if (out.length >= 12) break
  }
  return out
}

// The lines that are really unfinished: ✗ about the worker's own job. A line outside its job
// ("○ …", or a ✗ saying it is someone else's) counts only when Evani.App's own check of the
// worker's run failed in the files it changed itself (check state 'failing'): then the worker's
// word that it isn't its own doesn't stand. A failing test in other workers' files never blocks.
export function unmetTicks(report: string | null | undefined, check?: Pick<RunCheck, 'state'> | null): AcceptanceTick[] {
  return acceptanceTicks(report).filter((t) => !t.met && (!t.outside || check?.state === 'failing'))
}

// ---- The card ----

export interface ReadyDoneCheck {
  line?: string // "Not checked: …" (or why a failing check isn't its own)
  merged?: string // "Merged into the Evani.app branch (abc1234) after its checks passed." (src/shared/mergeOnGreen.ts)
  summary?: string // "3 of 4 things in your brief are met."
  // outside: not this job's work ("○" on the card, a neutral note; met is false). Older saved cards have none.
  ticks?: { met: boolean; text: string; outside?: boolean }[]
  details?: string[] // supplied descriptions/evidence, kept under the existing Details disclosure
}

const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : t)

const meaningful = (s: unknown): s is string => typeof s === 'string' && /\p{L}/u.test(s) && !/^(?:check|criterion)?\s*\d+[.)]?$/i.test(s.trim())

// ---- The brief's own criteria ----

const BRIEF_HEAD = /^\s*(?:#+\s*)?(?:\*\*)?(?:acceptance criteria|completion condition|done when)\b[^\n]*?:?\s*(?:\*\*)?\s*$/i
const BRIEF_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/

// The acceptance criteria a brief lists ("Acceptance criteria:" bullets, or a numbered
// "COMPLETION CONDITION" list), in order, or []. The card falls back to these words, and
// the send-back check counts its lines against them.
export function briefCriteria(brief: string | null | undefined): string[] {
  const lines = String(brief ?? '').split(/\r?\n/)
  const start = lines.findIndex((l) => BRIEF_HEAD.test(l))
  if (start < 0) return []
  const out: string[] = []
  for (const raw of lines.slice(start + 1)) {
    const item = BRIEF_ITEM.exec(raw)
    if (item) {
      if (out.length >= 12) break
      out.push(item[1].trim())
      continue
    }
    if (!raw.trim()) {
      if (out.length) break
      continue
    }
    // A wrapped item continues on an indented line; anything else ends the list.
    if (out.length && /^\s+\S/.test(raw)) out[out.length - 1] += ` ${raw.trim()}`
    else break
  }
  return out.filter((c) => meaningful(c))
}

// ---- Plain words for a line ----

// Common check words, said plainly ("typecheck" is the code check, "unit test" an automatic test).
const PLAIN_SWAPS: [RegExp, string][] = [
  [/`[^`]*`?/g, ''],
  [/\bnpm\s+(?:run\s+)?typecheck\b/gi, 'the code check'],
  [/\btypecheck(?:er|ed|s)?\b/gi, 'code check'],
  [/\bnpm\s+(?:run\s+)?test\b|\bnpm\s+test\b/gi, 'the tests'],
  [/\bunit tests\b/gi, 'automatic tests'],
  [/\bunit test\b/gi, 'automatic test'],
  [/\blint(?:er|ing)?\b/gi, 'style check'],
  [/\bstubs?\b|\bmocks?\b|\bmocked\b|\bstubbed\b/gi, 'stand-in'],
  [/\bheadless\b/gi, 'hidden'],
  [/\bregressions?\b/gi, 'old behaviour']
]

function swapPlain(s: string): string {
  let out = s
  for (const [re, to] of PLAIN_SWAPS) out = out.replace(re, to)
  return out.replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trim()
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// The line in plain words: as written, with common check words swapped, or its plain
// sentences and clauses only. '' when nothing plain is left.
export function plainLine(s: string | null | undefined, max = 200): string {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim()
  if (!meaningful(text)) return ''
  if (isPlainText(text)) return clip(text, max)
  const swapped = swapPlain(text)
  if (meaningful(swapped) && isPlainText(swapped)) return clip(capital(swapped), max)
  const parts = swapped.split(/;\s*|(?<=[.!?])\s+|\s+[—–]\s+/).map((p) => p.replace(/\s*\([^)]*\)/g, '').replace(/[.;:,\s]+$/, '').trim())
  const kept = parts.filter((p) => meaningful(p) && isPlainText(p))
  return kept.length ? clip(capital(kept.join('; ')), max) : ''
}

// ---- Mapping a report's line to the brief ----

const STOP = new Set('the a an and or of to in on for with is are be it its that this when then from by as at not no all each one'.split(' '))
const wordsOf = (s: string) => new Set(s.toLowerCase().match(/\p{L}[\p{L}\d'-]{2,}/gu)?.filter((w) => !STOP.has(w)) ?? [])

// The brief criterion a tick answers: by its number, else by wording, else by place when
// the report has exactly one line per criterion.
function briefFor(t: AcceptanceTick, index: number, criteria: readonly string[], count: number): string | undefined {
  if (!criteria.length) return undefined
  if (t.ordinal !== undefined) return criteria[t.ordinal - 1]
  const mine = wordsOf(`${t.text} ${t.evidence ?? ''}`)
  let best: { c: string; score: number } | undefined
  for (const c of criteria) {
    const theirs = wordsOf(c)
    const shared = [...theirs].filter((w) => mine.has(w)).length
    const score = theirs.size ? shared / theirs.size : 0
    if (shared >= 2 && score >= 0.3 && (!best || score > best.score)) best = { c, score }
  }
  if (best) return best.c
  return count === criteria.length ? criteria[index] : undefined
}

// What one tick says on the card, in plain words, in this order: the worker's own
// description; that description with common check words said plainly; the brief's own
// criterion (by number or wording); the plain parts of its description and evidence.
// A not-met tick leads with why. Never a placeholder: with nothing at all, it says the
// report gave no description. Technical evidence stays under Details.
function tickWords(t: AcceptanceTick, index: number, criteria: readonly string[] = [], count = 0): string {
  const scopeLabel = /^(?:source|actual|wiring|tests?|checks?)\b.*(?:synthetic|component|persistence|invocation|regressions|tests?)$/i.test(t.text) || /^source\/synthetic$/i.test(t.text)
  const clauses = [scopeLabel && t.evidence ? '' : t.text, t.evidence ?? ''].flatMap((s) => s.split(/;\s*|(?<=[.!?])\s+/))
    // Keep a supplied plain subject when the rest is a technical inventory
    // (e.g. "Settings and its ..."). Do not attempt to translate that inventory.
    .flatMap((s) => isPlainText(s) ? [s] : s.split(/\s+and its\s+/))
    .map((s) => s.trim()).filter((s) => meaningful(s) && isPlainText(s))
  const negative = clauses.find((s) => /\b(unverified|not verified|not checked|cannot|couldn.t|unable|failed|remain\w* un\w+|blocked)\b/i.test(s))
  const own = scopeLabel || !meaningful(t.text) ? '' : isPlainText(t.text) ? t.text : plainLine(t.text)
  const fromBrief = plainLine(briefFor(t, index, criteria, count) ?? '', 160)
  const criterion = own || fromBrief
  if (t.outside) {
    // Outside this job: the criterion, then whose it is (its plain reason), never "not met".
    const why = plainLine(t.evidence, 115) || 'outside this job'
    return clip(criterion ? `${clip(criterion, 100)} — ${why}` : capital(why), 220)
  }
  const words = !t.met && negative
    ? (criterion && t.evidence && !negative.includes(criterion) ? `${clip(criterion, 100)} — ${clip(negative, 115)}` : negative)
    : criterion || clauses.join('; ') || plainLine(t.evidence)
  return words ? clip(words, 220) : `Check ${t.ordinal ?? index + 1}: the report gave no description of it.`
}

// The fallback sentence earlier versions saved on cards: re-rendered, never shown again.
const OLD_PLACEHOLDER = /a plain description of check \d+ is unavailable/i
const usable = (s: unknown): s is string => meaningful(s) && isPlainText(s) && !OLD_PLACEHOLDER.test(s)

// A saved card's lines, shown again. Lines that are fine stay as saved. When any line is
// a bare number or the old placeholder, the lines are re-rendered from this card's own
// saved Details (each worker line, verbatim) or stored report, matched by number and
// status, with the brief's criteria as the fallback words. The saved card itself, its
// summary and its statuses are never changed.
export function doneCheckForDisplay(check: ReadyDoneCheck | undefined, report?: string | null, brief?: string | null): ReadyDoneCheck | undefined {
  if (!check) return undefined
  if (!check.ticks?.some((t) => !usable(t.text))) return check
  const criteria = briefCriteria(brief)
  const fromDetails = acceptanceTicks(`Acceptance:\n${(check.details ?? []).join('\n')}`)
  const fromReport = acceptanceTicks(report)
  const source = fromDetails.length === check.ticks.length ? fromDetails : fromReport
  const count = check.ticks.length
  return { ...check, ticks: check.ticks.map((t, i) => {
    const said = typeof t.text === 'string' ? t.text : ''
    const n = /^\s*(\d+)[.)]?\s*$/.exec(said)?.[1] ?? /plain description of check (\d+)/i.exec(said)?.[1]
    const ordinal = n ? Number(n) : i + 1
    // By its explicit number; an unnumbered line only by place, when there is one line per saved tick.
    const matches = source.filter((s, k) => s.ordinal !== undefined ? s.ordinal === ordinal : source.length === count && k + 1 === ordinal)
    const recovered = matches.length === 1 && matches[0].met === t.met && !!matches[0].outside === !!t.outside ? matches[0] : undefined
    // A plain saved line whose source isn't recoverable stays as it was.
    if (!recovered && usable(t.text)) return t
    return { met: t.met, text: tickWords(recovered ?? { met: t.met, text: '', ordinal, ...(t.outside ? { outside: true as const } : {}) }, i, criteria, count), ...(t.outside ? { outside: true } : {}) }
  }) }
}

// ---- Holding workers to the format ----

export const ACCEPTANCE_LINE_FORMAT = [
  '✓ <criterion in plain words> — <evidence>',
  '✗ <criterion in plain words> — <why not>',
  '○ <criterion in plain words> — <why it is outside your job, e.g. whose work fails>'
] as const

// When to use the third form, said once wherever the format is taught.
export const ACCEPTANCE_OUTSIDE_RULE =
  'Use ○ only for something outside your own job, for example tests that fail in files another worker is changing; ' +
  'it is shown as a note and never counts against you. Anything about your own work is ✓ or ✗.'

// What is wrong with a report's Acceptance block for a brief with these criteria, in plain
// words for the worker ([] when it is fine, or when there is nothing to check).
// exact false: several workers share the brief, so fewer lines than criteria is fine.
export function acceptanceProblems(report: string | null | undefined, criteria: readonly string[], exact = true): string[] {
  const ticks = acceptanceTicks(report)
  if (!ticks.length) return criteria.length ? ['Your report has no "Acceptance:" block with ✓ or ✗ lines.'] : []
  const out: string[] = []
  if (exact && ticks.length < criteria.length) out.push(`It has ${ticks.length} line${ticks.length === 1 ? '' : 's'} for ${criteria.length} criteria: give one line per criterion.`)
  ticks.forEach((t, i) => {
    const n = t.ordinal ?? i + 1
    if (!meaningful(t.text)) out.push(`Line ${n} has no description of the criterion.`)
    else if (!plainLine(t.text)) out.push(`Line ${n} describes the criterion only in technical words.`)
    if (!t.evidence || !meaningful(t.evidence)) out.push(t.met ? `Line ${n} has no evidence.` : t.outside ? `Line ${n} doesn't say why it is outside your job.` : `Line ${n} doesn't say why it isn't met.`)
  })
  return out
}

export const ACCEPTANCE_RESTATE_PREFIX = '[From Evani.App] Restate your Acceptance block for the user.'

// The one send-back: what to fix, the exact format, and the brief's criteria to answer.
export function acceptanceRestateText(problems: readonly string[], criteria: readonly string[]): string {
  const list = criteria.length ? `\n\nYour brief's criteria, in order:\n${criteria.map((c, i) => `${i + 1}. ${clip(c.replace(/\s+/g, ' '), 300)}`).join('\n')}` : ''
  return (
    `${ACCEPTANCE_RESTATE_PREFIX} Your report's Acceptance block isn't complete enough for their card yet. What to fix: ${problems.join(' ')}\n\n` +
    'Reply with your final report again (keep its other parts), ending with this block: "Acceptance:" on its own line, then one line per criterion of your brief, ' +
    'in the brief\'s order, each exactly in one of these forms:\n' +
    `${ACCEPTANCE_LINE_FORMAT.join('\n')}\n\n` +
    'The criterion part says in plain words what now works, for someone who is not technical (no file names, paths, code or commands). ' +
    'The part after the dash is the evidence (what you ran or saw) or, for ✗, why it isn\'t met, or, for ○, why it is outside your job. Every line needs both parts. ' +
    `${ACCEPTANCE_OUTSIDE_RULE} ` +
    `Don't start new work for this.${list}`
  )
}

// Why it wasn't checked, from its report (it was asked to say), in plain words.
export function uncheckedReason(report: string | null | undefined): string {
  const said = sentencesOf(String(report ?? '').replace(/\s+/g, ' ')).find(
    (s) =>
      /\b(check|checks|checked|test|tests|tested|verify|verified|build|run)\b/i.test(s) &&
      /\b(can'?t|cannot|couldn'?t|could not|no |not |isn'?t|without|permission|unable)\b/i.test(s) &&
      plainStatement(s)
  )
  return said ? clip(said.replace(/^[-*•]\s*/, ''), 220) : ''
}

// What the ready card says about a finished worker's checks.
// brief: the request the work answered; its acceptance criteria are the fallback words.
// merged: its work is in the project's main working branch (helpers merge on green), as the card says it.
export function readyDoneCheck(check: RunCheck | undefined, report: string | null | undefined, brief?: string | null, merged?: string | null): ReadyDoneCheck | undefined {
  const out: ReadyDoneCheck = merged ? { merged } : {}
  if (check?.state === 'unchecked') out.line = `Not checked: ${check.note || uncheckedReason(report) || 'it changed files, but no check ran after its last change.'}`
  else if (check?.state === 'failing') out.line = `Not checked: its last check failed${check.note ? ` (${check.note})` : '.'}`
  else if (check?.state === 'others') out.line = 'Its check fails in someone else’s files (another job’s unfinished changes), not in the ones it changed.'
  const ticks = acceptanceTicks(report)
  if (ticks.length) {
    // Lines outside this job are notes: they are not counted as met or missed.
    const own = ticks.filter((t) => !t.outside)
    const met = own.filter((t) => t.met).length
    const outside = ticks.length - own.length
    const note = outside ? ` ${outside === 1 ? '1 note is' : `${outside} notes are`} about someone else’s work.` : ''
    out.summary = !own.length ? `Nothing in your brief is left undone.${note}` : `${met === own.length ? `All ${own.length} things` : `${met} of ${own.length} things`} in your brief are met.${note}`
    const criteria = briefCriteria(brief)
    out.ticks = ticks.map((t, i) => ({ met: t.met, text: tickWords(t, i, criteria, ticks.length), ...(t.outside ? { outside: true } : {}) }))
    out.details = ticks.map((t, i) => `${t.met ? '✓' : t.outside ? '○' : '✗'} ${t.ordinal ?? i + 1}: ${[t.text, t.evidence].filter(Boolean).join(' — ') || 'No description supplied.'}`)
  }
  return out.line || out.summary || out.merged ? out : undefined
}
