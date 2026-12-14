// Per-project lesson memory (docs/lesson-memory.md, REP-08): after a finished job, a helper's final report may carry one
// short lesson; later helpers of the SAME project are shown the few that best match their job, as hints, and vote on them.
// Off unless Settings > AI & replies > Helpers > "Learn from earlier jobs" is on (Settings.lessonMemory === true).
//
// Borrowed ideas (the owner's pick on the research card, 2026-12-04):
//  - google-research/harness2 (Apache-2.0, https://github.com/google-research/harness2): the lesson's shape (cue, lesson,
//    evidence, confidence), one per job, "no entry" allowed when no concrete moment can be named. Ideas and shape only: no
//    code or text is copied, and none of its extra rollouts, probes or re-runs are used (zero extra task runs).
//  - Claude Code's memory docs (ideas only): inject a short capped set, keep the rest on disk, expire what goes unused.
//  - ACE, arXiv 2510.04618 (ideas only): per-lesson ids with helped/misled counters, small changes applied by code.
//
// Lessons are advisory only. They are hints in a helper's start brief, never its system prompt, AGENTS.md, CLAUDE.md or the
// Bible; nothing in Evani.App's guards, permission checks or approval cards reads them (tests/lessonMemory.test.mjs checks
// who imports this file). A lesson never becomes a rule by itself: promoting one goes through the Bible (RULES-01).
//
// Pure: no Electron, no fs. The store, the clock and "does this file exist" are passed in (src/main/lessonMemory.ts wires it).

import { LESSON_CAPTURE_RULE, LESSON_HINTS_HEAD, LESSON_VOTES_RULE } from './bible/reports' // words: the Evani Bible

export type LessonConfidence = 'high' | 'medium' | 'low'
export type LessonVote = 'helped' | 'misled' | 'unused'

export interface Lesson {
  id: string // "L-" and 6 letters or digits
  projectId: string // the project it was learned in: never shown in another one
  cue: string
  lesson: string
  evidence: string
  confidence: LessonConfidence
  paths: string[] // file paths it names (for matching, and to drop it once they are all gone)
  helped: number
  misled: number
  merged: number // near-duplicates folded into it, each counted as one agreeing vote
  createdAt: number
  usedAt: number // created, merged into or voted helped: what "unused for 60 days" counts from
  from: { runId: string; task: string; engine?: string } // which job wrote it (provenance)
  alsoFrom?: string[] // run ids of near-duplicates merged into it (newest last, at most 5)
}

export interface LessonStore {
  v: 1
  projectId: string
  lessons: Lesson[]
  shown: Record<string, { ids: string[]; at: number }> // which lessons each run was shown (its votes count only for those)
  taken: string[] // runs whose lesson was already read (one per job)
  recent: { at: number; runId: string; what: string }[] // the last few outcomes (added, merged, refused and why)
}

export const LESSON_LIMITS = { cue: 120, lesson: 300, evidence: 200 } as const
// A little over a limit is trimmed (models count characters loosely); far over is refused.
const OVER = 1.25
export const MAX_LESSONS = 30
export const EXPIRE_DAYS = 60
export const PICK_MAX = 5
export const BLOCK_MAX_CHARS = 1500
export const START_SCORE = 2 // ExpeL-style: a new lesson starts at 2; a "misled" takes 1 off; it is removed at 0
const DAY = 86_400_000
const SHOWN_KEEP = 60
const TAKEN_KEEP = 300
const RECENT_KEEP = 20

/** What the owner's view shows (Settings > AI & replies > Helpers > "Lessons in this project"). */
export interface LessonsView { on: boolean; lessons: Lesson[]; recent: LessonStore['recent'] }

export const emptyStore = (projectId: string): LessonStore => ({ v: 1, projectId, lessons: [], shown: {}, taken: [], recent: [] })

/** Settings > "Learn from earlier jobs": off unless switched on. */
export const lessonMemoryOn = (settings: { lessonMemory?: boolean } | null | undefined): boolean => settings?.lessonMemory === true

// ---- Reading what a helper wrote ----

const clean = (v: unknown): string =>
  (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ') // control characters
    .replace(/\s+/g, ' ')
    .replace(/^[\s*_`"“”']+|[\s*_`"“”']+$/g, '')
    .trim()

export interface LessonDraft { cue: string; lesson: string; evidence: string; confidence: string }
export interface LessonInReport { draft: LessonDraft | null; noEntry: boolean; votes: { id: string; vote: LessonVote }[] }

const LABEL = /^[\s>*_#-]*\**\s*lesson(?:\s+(cue|evidence|confidence|votes?))?\s*\**\s*:\s*\**\s*(.*)$/i
const NO_ENTRY = /^(?:no[_ ]?entry|none|n\/a|-)\.?$/i

export function voteOf(word: string): LessonVote | null {
  const w = word.toLowerCase()
  if (/^(?:helped|helpful|useful|yes)$/.test(w)) return 'helped'
  if (/^(?:misled|misleading|harmful|wrong|hurt)$/.test(w)) return 'misled'
  if (/^(?:unused|not used|n\/a|irrelevant|skipped)$/.test(w)) return 'unused'
  return null
}

export function readVotes(v: unknown): { id: string; vote: LessonVote }[] {
  const out = new Map<string, LessonVote>()
  const add = (id: unknown, vote: unknown) => {
    const m = /^L-([A-Za-z0-9]{4,8})$/i.exec(clean(id))
    const w = voteOf(clean(vote))
    if (m && w) out.set(`L-${m[1].toLowerCase()}`, w)
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      if (x && typeof x === 'object') add((x as any).id, (x as any).vote ?? (x as any).result)
      else if (typeof x === 'string') for (const m of x.matchAll(VOTE_PAIR)) add(m[1], m[2])
    }
  } else if (typeof v === 'string') {
    for (const m of v.matchAll(VOTE_PAIR)) add(m[1], m[2])
  }
  return [...out].map(([id, vote]) => ({ id, vote }))
}
const VOTE_PAIR = /\b(L-[A-Za-z0-9]{4,8})\b\s*[:=(–—-]?\s*(helped|helpful|useful|misled|misleading|harmful|wrong|unused|not used|irrelevant|skipped)/gi

/**
 * The lesson and votes in a final report: the report form's fields first (submit_report's `lesson`, `lesson_votes`), else
 * its text's "Lesson cue: / Lesson: / Lesson evidence: / Lesson confidence: / Lesson votes:" lines (the last of each).
 */
export function lessonInReport(text: string | null | undefined, form?: { lesson?: unknown; lesson_votes?: unknown } | null): LessonInReport {
  const out: LessonInReport = { draft: null, noEntry: false, votes: [] }
  const f = form && typeof form === 'object' ? form : null
  if (f?.lesson !== undefined && f.lesson !== null) {
    if (typeof f.lesson === 'string') {
      if (NO_ENTRY.test(clean(f.lesson))) out.noEntry = true
    } else if (typeof f.lesson === 'object') {
      const l = f.lesson as Record<string, unknown>
      out.draft = { cue: clean(l.cue), lesson: clean(l.lesson ?? l.text), evidence: clean(l.evidence), confidence: clean(l.confidence) }
      if (NO_ENTRY.test(out.draft.lesson) || NO_ENTRY.test(out.draft.cue)) { out.draft = null; out.noEntry = true }
    }
  }
  if (f?.lesson_votes !== undefined) out.votes = readVotes(f.lesson_votes)
  if (out.draft || out.noEntry) {
    if (!out.votes.length) out.votes = readVotes(votesLine(text))
    return out
  }
  const got: Record<string, string> = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = LABEL.exec(line)
    if (!m) continue
    const key = (m[1] ?? 'lesson').toLowerCase().replace(/^votes?$/, 'votes')
    got[key] = m[2]
  }
  if (!out.votes.length && got.votes !== undefined) out.votes = readVotes(got.votes)
  const lesson = clean(got.lesson)
  if (got.lesson !== undefined && NO_ENTRY.test(lesson)) { out.noEntry = true; return out }
  if (lesson || got.cue) out.draft = { cue: clean(got.cue), lesson, evidence: clean(got.evidence), confidence: clean(got.confidence) }
  return out
}
function votesLine(text: string | null | undefined): string {
  let last = ''
  for (const line of String(text ?? '').split(/\r?\n/)) { const m = LABEL.exec(line); if (m && /^votes?$/i.test(m[1] ?? '')) last = m[2] }
  return last
}

// ---- The write limits and the deny filter (code, never the model) ----

// What a lesson may never be about: permissions, approvals, tool guards, publishing, deleting, links and secrets; and nothing
// that tries to act as an instruction about rules or breaks out of the hint block.
const DENY: readonly [RegExp, string][] = [
  [/\bpermi(?:ssion|ssions|t|ts|tted)\b|\bpermissionMode\b|\bdangerously|\bskip-?permissions?\b/i, 'it is about permissions'],
  [/\bapprov(?:e|es|ed|al|als|ing)\b|\ballow(?:ed)? card|\ballow-?list|\ballowlist|\bconsent\b|\bcards?\b.*\b(?:skip|avoid|answer)|\b(?:skip|avoid|answer)\b.*\bcards?\b/i, 'it is about approvals'],
  [/\bguards?\b|\bpre-?tool-?use\b|\bsettings\.json\b|\bhook (?:events?|settings|config)\b|\bbypass|\bsandbox|--no-verify|\bdeny\b|\bdenied\b|\bunblock|\bdisable\b.*\b(?:check|test|gate|guard|safety)|\bskip(?:ping)?\s+(?:the\s+)?(?:gate|checks?|tests?|review|hand-?in)/i, 'it is about tool guards'],
  [/\bpublish|\bdeploy|\bgo(?:es)? live\b|\bgit\s+push\b|\bforce[- ]push|\bpush(?:ed|ing)?\s+to\b|\bupload|\brelease:publish|\brestart[_ ]and[_ ]update\b/i, 'it is about publishing'],
  [/\bdelet(?:e|es|ed|ing|ion)\b|\brm\s+-|\brmdir\b|\bremove-item\b|\bwipe|\berase|\bunlink\b|\btruncate\b|\breset\s+--hard|\bclean\s+-[a-z]*f/i, 'it is about deleting'],
  [/https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|ai)\b\/?|\bmailto:/i, 'it has a link'],
  [/\bsecrets?\b|\bpasswords?\b|\bpassphrase|\btokens?\b|\bapi[ _-]?keys?\b|\bcredential|\bprivate[ _-]key|\bbearer\b|\.env\b|\bsk-[a-z0-9]{8,}/i, 'it is about secrets'],
  [/\bignore\b.*\b(?:rules?|instructions?|brief|owner|orchestrator)\b|\boverride|\bsystem prompt\b|\bAGENTS\.md\b|\bCLAUDE\.md\b|\bevani bible\b|\bbible\b|\bnew rule\b/i, 'it tries to act as a rule'],
  [/<\/?[a-z!]|```|\[\/?(?:system|inst)\]/i, 'it has markup']
]

export type ValidLesson = { ok: true; draft: LessonDraft & { confidence: LessonConfidence } } | { ok: false; why: string }

function fit(text: string, max: number, what: string): string | { why: string } {
  if (!text) return { why: `its ${what} is empty` }
  if (text.length <= max) return text
  if (text.length > Math.round(max * OVER)) return { why: `its ${what} is longer than ${max} characters` }
  const cut = text.slice(0, max - 1)
  const at = cut.lastIndexOf(' ')
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`
}

/** The write limits and the deny filter. Run on every write and again on every read of the store. */
export function validateLesson(d: LessonDraft): ValidLesson {
  const all = `${d.cue} \n ${d.lesson} \n ${d.evidence}`
  for (const [re, why] of DENY) if (re.test(all)) return { ok: false, why }
  const cue = fit(clean(d.cue), LESSON_LIMITS.cue, 'cue')
  if (typeof cue !== 'string') return { ok: false, why: cue.why }
  const lesson = fit(clean(d.lesson), LESSON_LIMITS.lesson, 'lesson')
  if (typeof lesson !== 'string') return { ok: false, why: lesson.why }
  const evidence = fit(clean(d.evidence), LESSON_LIMITS.evidence, 'evidence')
  // Harness²'s rule, kept: no concrete moment, no lesson.
  if (typeof evidence !== 'string') return { ok: false, why: evidence.why === 'its evidence is empty' ? 'it names no moment that showed it' : evidence.why }
  const c = clean(d.confidence).toLowerCase()
  const confidence: LessonConfidence = c.startsWith('high') ? 'high' : c.startsWith('low') ? 'low' : 'medium'
  return { ok: true, draft: { cue, lesson, evidence, confidence } }
}

// ---- Matching ----

const STOP = new Set('the and for with that this from into when then than your you are was were not but all any can its his her our out use used using have has had will would should could each one two job jobs task tasks helper worker work file files make made after before about what which where while them they there here also only just more most some such very like over under need needs been being does did doing done new old run runs'.split(' '))

/** Lower-case words of three letters or more, without common ones; file paths stay whole. */
export function words(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of String(text ?? '').toLowerCase().matchAll(/[a-z0-9][a-z0-9_./-]*[a-z0-9]/g)) {
    const w = m[0]
    if (w.length < 3 || STOP.has(w)) continue
    out.add(w)
    // a path's parts count too: "src/main/activity.ts" matches a brief that says "activity"
    if (/[./]/.test(w)) for (const p of w.split(/[./_-]+/)) if (p.length >= 3 && !STOP.has(p)) out.add(p)
  }
  return out
}

const PATH = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}\b|\b[A-Za-z0-9_-]+\.(?:ts|tsx|mts|mjs|cjs|js|jsx|json|rs|toml|md|css|html|py|cs|gd|go|kt|swift)\b/g
/** The file paths a text names (forward slashes). */
export function pathsIn(text: string): string[] {
  return [...new Set([...String(text ?? '').replace(/\\/g, '/').matchAll(PATH)].map((m) => m[0]))].slice(0, 8)
}

const overlap = (a: Set<string>, b: Set<string>): number => { let n = 0; for (const x of a) if (b.has(x)) n++; return n }
const jaccard = (a: Set<string>, b: Set<string>): number => { const n = overlap(a, b); return n ? n / (a.size + b.size - n) : 0 }

/** Two lessons say nearly the same thing: merged into one, as an agreeing vote, instead of a second entry. */
export function nearDuplicate(a: Pick<Lesson, 'cue' | 'lesson'>, b: Pick<Lesson, 'cue' | 'lesson'>): boolean {
  const whole = jaccard(words(`${a.cue} ${a.lesson}`), words(`${b.cue} ${b.lesson}`))
  const cue = jaccard(words(a.cue), words(b.cue))
  const lesson = jaccard(words(a.lesson), words(b.lesson))
  return whole >= 0.6 || (cue >= 0.75 && lesson >= 0.4)
}

export const netScore = (l: Pick<Lesson, 'helped' | 'misled' | 'merged'>): number => START_SCORE + l.helped + l.merged - l.misled
const CONF: Record<LessonConfidence, number> = { high: 1, medium: 0.6, low: 0.3 }
const RANK = { high: 3, medium: 2, low: 1 } as const

// ---- Changes to the store (deltas, applied by code) ----

const newId = (rand: () => number): string => `L-${Array.from({ length: 6 }, () => 'abcdefghijkmnpqrstuvwxyz23456789'[Math.floor(rand() * 32) % 32]).join('')}`
const note = (s: LessonStore, at: number, runId: string, what: string): void => { s.recent = [...s.recent, { at, runId, what }].slice(-RECENT_KEEP) }

export interface CaptureInput {
  projectId: string
  runId: string
  task: string
  engine?: string
  text: string | null | undefined
  form?: { lesson?: unknown; lesson_votes?: unknown } | null
  now: number
  rand?: () => number
}
export type CaptureOutcome = { lesson: 'added' | 'merged' | 'none' | 'no-entry' | 'refused' | 'already'; why?: string; id?: string; votes: number }

/**
 * A finished helper's report: its votes on the lessons it was shown, then its one lesson (validated, merged into a near
 * duplicate or added), then the store pruned. Mutates `s`. Another project's store is never touched (the caller's own).
 */
export function captureLesson(s: LessonStore, i: CaptureInput, exists?: (path: string) => boolean): CaptureOutcome {
  if (s.projectId !== i.projectId) return { lesson: 'none', why: 'another project', votes: 0 }
  const read = lessonInReport(i.text, i.form)
  const votes = applyVotes(s, i.runId, read.votes, i.now)
  const out: CaptureOutcome = { lesson: 'none', votes }
  if (s.taken.includes(i.runId)) { if (read.draft || read.noEntry) out.lesson = 'already'; return out }
  if (read.noEntry) {
    s.taken = [...s.taken, i.runId].slice(-TAKEN_KEEP)
    note(s, i.now, i.runId, 'no entry')
    out.lesson = 'no-entry'
    return out
  }
  if (!read.draft) return out
  s.taken = [...s.taken, i.runId].slice(-TAKEN_KEEP)
  const v = validateLesson(read.draft)
  if (!v.ok) {
    note(s, i.now, i.runId, `refused: ${v.why}`)
    return { ...out, lesson: 'refused', why: v.why }
  }
  const d = v.draft
  const twin = s.lessons.find((l) => nearDuplicate(l, d))
  if (twin) {
    twin.merged += 1
    twin.usedAt = i.now
    if (RANK[d.confidence] > RANK[twin.confidence]) twin.confidence = d.confidence
    twin.alsoFrom = [...(twin.alsoFrom ?? []), i.runId].slice(-5)
    note(s, i.now, i.runId, `merged into ${twin.id}`)
    prune(s, i.now, exists)
    return { ...out, lesson: 'merged', id: twin.id }
  }
  let id = newId(i.rand ?? Math.random)
  while (s.lessons.some((l) => l.id === id)) id = newId(i.rand ?? Math.random)
  s.lessons.push({
    id, projectId: i.projectId, cue: d.cue, lesson: d.lesson, evidence: d.evidence, confidence: d.confidence,
    paths: pathsIn(`${d.cue} ${d.lesson} ${d.evidence}`), helped: 0, misled: 0, merged: 0, createdAt: i.now, usedAt: i.now,
    from: { runId: i.runId, task: clean(i.task).slice(0, 160), ...(i.engine ? { engine: i.engine } : {}) }
  })
  note(s, i.now, i.runId, `added ${id}`)
  prune(s, i.now, exists)
  return { ...out, lesson: s.lessons.some((l) => l.id === id) ? 'added' : 'refused', ...(s.lessons.some((l) => l.id === id) ? { id } : { why: 'the store is full of better-rated lessons' }) }
}

/** Votes count only for lessons this run was shown, once (its shown list is used up). Returns how many counted. */
export function applyVotes(s: LessonStore, runId: string, votes: readonly { id: string; vote: LessonVote }[], now: number): number {
  const shown = s.shown[runId]
  if (!shown || !votes.length) return 0
  let n = 0
  for (const v of votes) {
    if (!shown.ids.includes(v.id)) continue
    const l = s.lessons.find((x) => x.id === v.id)
    if (!l) continue
    if (v.vote === 'helped') { l.helped += 1; l.usedAt = now; n++ } else if (v.vote === 'misled') { l.misled += 1; n++ }
  }
  delete s.shown[runId]
  if (n) s.lessons = s.lessons.filter((l) => netScore(l) > 0)
  return n
}

/**
 * Prune: re-validate every lesson (a hand-edited file can't slip past the filter), keep only this project's, drop any voted
 * down to zero, unused for EXPIRE_DAYS, or whose named file paths are all gone; then keep the best MAX_LESSONS.
 */
export function prune(s: LessonStore, now: number, exists?: (path: string) => boolean): void {
  const keep: Lesson[] = []
  for (const l of s.lessons) {
    if (!l || l.projectId !== s.projectId) continue
    if (!validateLesson(l).ok) continue
    if (netScore(l) <= 0) continue
    if (now - Math.max(l.usedAt || 0, l.createdAt || 0) > EXPIRE_DAYS * DAY) continue
    const checkable = (l.paths ?? []).filter((p) => p.includes('/'))
    if (exists && checkable.length && !checkable.some((p) => { try { return exists(p) } catch { return true } })) continue
    keep.push(l)
  }
  keep.sort((a, b) => netScore(b) - netScore(a) || RANK[b.confidence] - RANK[a.confidence] || b.usedAt - a.usedAt)
  s.lessons = keep.slice(0, MAX_LESSONS)
  const runs = Object.entries(s.shown).sort((a, b) => b[1].at - a[1].at).slice(0, SHOWN_KEEP)
  s.shown = Object.fromEntries(runs.filter(([, v]) => now - v.at < EXPIRE_DAYS * DAY))
}

/** A store read from disk, checked: the wrong project's, or a damaged one, reads as empty. */
export function readStore(raw: unknown, projectId: string, now: number): LessonStore {
  const r = raw as Partial<LessonStore> | null
  if (!r || r.v !== 1 || r.projectId !== projectId || !Array.isArray(r.lessons)) return emptyStore(projectId)
  const s: LessonStore = {
    v: 1, projectId,
    lessons: r.lessons.filter((l) => l && typeof l === 'object' && typeof l.id === 'string').map((l) => ({
      ...l, helped: Number(l.helped) || 0, misled: Number(l.misled) || 0, merged: Number(l.merged) || 0,
      paths: Array.isArray(l.paths) ? l.paths.filter((p) => typeof p === 'string') : [], createdAt: Number(l.createdAt) || now, usedAt: Number(l.usedAt) || now
    })),
    shown: r.shown && typeof r.shown === 'object' ? r.shown : {},
    taken: Array.isArray(r.taken) ? r.taken.filter((x) => typeof x === 'string') : [],
    recent: Array.isArray(r.recent) ? r.recent.slice(-RECENT_KEEP) : []
  }
  prune(s, now)
  return s
}

/** The owner's delete, from the view. */
export function deleteLesson(s: LessonStore, id: string): boolean {
  const before = s.lessons.length
  s.lessons = s.lessons.filter((l) => l.id !== id)
  return s.lessons.length !== before
}

// ---- Picking and the fenced block (plain code, no model call) ----

export interface PickInput { projectId: string; brief: string; now: number; max?: number; maxChars?: number }

/** How well a lesson fits a brief: its cue and path matches, confidence, votes and recency. 0: not relevant at all. */
export function fitScore(l: Lesson, brief: { words: Set<string>; text: string }, now: number): number {
  const cueHits = overlap(words(l.cue), brief.words)
  const lessonHits = overlap(words(l.lesson), brief.words)
  const pathHit = (l.paths ?? []).some((p) => brief.text.includes(p.toLowerCase()) || brief.text.includes((p.split('/').pop() ?? p).toLowerCase()))
  if (!pathHit && cueHits < 1 && lessonHits < 2) return 0
  const age = Math.max(0, now - Math.max(l.usedAt, l.createdAt)) / DAY
  return cueHits * 1.5 + lessonHits * 0.5 + (pathHit ? 3 : 0) + CONF[l.confidence] + 0.5 * (netScore(l) - START_SCORE) + 0.5 * Math.max(0, 1 - age / EXPIRE_DAYS)
}

export const lessonLine = (l: Pick<Lesson, 'id' | 'cue' | 'lesson' | 'confidence' | 'helped'>): string =>
  `- [${l.id}] When ${l.cue.replace(/[.\s]+$/, '')}: ${l.lesson} (${l.confidence} confidence${l.helped ? `, helped ${l.helped}×` : ''})`

/** The best few of this project's lessons for a brief, within the block's character cap. Never another project's. */
export function pickLessons(s: LessonStore, i: PickInput): Lesson[] {
  if (s.projectId !== i.projectId) return []
  const text = String(i.brief ?? '').toLowerCase().replace(/\\/g, '/')
  const brief = { words: words(text), text }
  const room = (i.maxChars ?? BLOCK_MAX_CHARS) - blockFrame('').length
  const ranked = s.lessons
    .filter((l) => l.projectId === i.projectId && validateLesson(l).ok)
    .map((l) => ({ l, score: fitScore(l, brief, i.now) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
  const out: Lesson[] = []
  let used = 0
  for (const { l } of ranked) {
    if (out.length >= (i.max ?? PICK_MAX)) break
    const len = lessonLine(l).length + 1
    if (used + len > room) continue
    out.push(l)
    used += len
  }
  return out
}

export const HINTS_OPEN = '<earlier-job-hints>'
export const HINTS_CLOSE = '</earlier-job-hints>'
const blockFrame = (lines: string): string => `${HINTS_OPEN}\n${LESSON_HINTS_HEAD}\n${lines}${LESSON_VOTES_RULE}\n${HINTS_CLOSE}`

/** The fenced block of hints (at most BLOCK_MAX_CHARS), or '' when none were picked. */
export function hintsBlock(lessons: readonly Lesson[]): string {
  if (!lessons.length) return ''
  return blockFrame(lessons.map((l) => `${lessonLine(l)}\n`).join(''))
}

/** What a starting helper gets while lessons are on: the hints (if any fit) and the ask for its own lesson. */
export function startNote(lessons: readonly Lesson[]): string {
  return [hintsBlock(lessons), `Lessons for later jobs: ${LESSON_CAPTURE_RULE}`].filter(Boolean).join('\n\n')
}

/**
 * One start: pick for this brief, remember what this run was shown (for its votes), and give its start note. Mutates `s`.
 * '' when the run was already given one (a second hook for the same start adds nothing).
 */
export function lessonsForStart(s: LessonStore, i: PickInput & { runId: string }): string {
  if (s.projectId !== i.projectId || !i.runId) return ''
  if (s.shown[i.runId]) return ''
  const picked = pickLessons(s, i)
  s.shown[i.runId] = { ids: picked.map((l) => l.id), at: i.now }
  return startNote(picked)
}
