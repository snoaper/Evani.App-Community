// "5 Whys" for problem requests. When the prompt engineer reads a request as a problem (something
// broken, an error, a crash, a regression), the confirmed brief carries ROOT_CAUSE_LINE. The harness
// (src/main/rootCause.ts) then gives the first worker of that request the 5 Whys directive and at
// least Opus 5.5 high (gpt-6.1-sol high on an OpenAI account, never Astra). The worker runs a short,
// bounded root-cause analysis before its first code edit, posts it once to the orchestrator chat as an
// information-only card ("What we found and what we're doing about it") with a comment box, and goes
// straight on to the fix: nothing waits for a reply. A comment typed in the card's box reaches the
// running worker as the owner's own message (and the orchestrator sees it as a direct-helper note).
//
// Limits (the owner's defaults): at most MAX_CAUSES separate causes, at most MAX_WHYS whys each; stop
// once a why reaches something this app or project controls; don't trace across unrelated parts; one
// root cause unless the evidence really splits. They are in the directive and checked by checkFiveWhys.
//
// Pure (no Electron, no files): the renderer, the main process and tests/fiveWhys.test.mjs load it.

import { visibleTextProblems } from './cardContract'
import { codexWorkerModels, isAstraModel, type CodexModel } from './providers'
import type { Worker } from './workers'
import { FIVE_WHYS_DIRECTIVE, FIVE_WHYS_HEAD } from './bible/work' // words: the Evani Bible (WORK-19)

export const FIVE_WHYS_TITLE = 'What we found and what we’re doing about it'
export const MAX_CAUSES = 3
export const MAX_WHYS = 5
export const SHARE_ROOT_CAUSE_TOOL = 'share_root_cause'
export const SHARE_ROOT_CAUSE_FULL_NAME = `mcp__vibedeck__${SHARE_ROOT_CAUSE_TOOL}`

// ---- Is this a problem request? ----
// A plain word check, no model call. 'problem': it reports something broken or asks for a bug fix.
// 'feature': it asks for something new or different ("add", "make it blue"), with nothing broken.
// 'none': neither (a question, chat, or too little to tell).

export type ProblemKind = 'problem' | 'feature' | 'none'

const PROBLEM_WORDS = new RegExp(
  '\\b(' +
    [
      'bugs?', 'buggy', 'errors?', 'erroring', 'errored', 'exceptions?', 'crash(?:es|ed|ing)?', 'broken', 'breaks', 'broke',
      'regress(?:ion|ions|ed)?', 'fail(?:s|ed|ing|ure|ures)?', 'freez(?:e|es|ing)', 'froze(?:n)?', 'hang(?:s|ing)?', 'stuck',
      'glitch(?:es|y)?', 'not working', "doesn'?t work", 'does not work', "isn'?t working", "won'?t (?:start|load|open|save|run|work|show)",
      "can'?t (?:open|load|save|start|log ?in|sign ?in|see)", 'stopped working', 'no longer', 'any ?more', 'wrong', 'incorrect(?:ly)?',
      'missing', 'disappear(?:s|ed|ing)?', 'vanish(?:es|ed)?', 'blank (?:screen|page|window)', 'white screen', 'black screen',
      'flicker(?:s|ing)?', 'jitter(?:s|y|ing)?', 'stutter(?:s|ing)?', 'lag(?:s|gy|ging)?', 'leak(?:s|ing)?', 'timed? ?out', 'timeouts?',
      'undefined', 'null pointer', 'stack ?trace', 'traceback', 'panic(?:s|ked)?', 'throws an?', 'threw an?', '(?:500|404) (?:error|page)', 'error (?:500|404)', 'not loading',
      'still not fixed', 'keeps? (?:happening|crashing|failing|breaking|resetting)', 'weird(?:ly)?', 'odd behaviou?r', 'misbehav(?:es|ing)',
      'out of sync', 'overlap(?:s|ping)?', 'cut off', 'garbled', 'corrupt(?:ed|s)?', 'losing', 'loses'
    ].join('|') +
    ')\\b',
  'i'
)
// "fix …", "debug …", "why does … crash": asking for a repair.
const FIX_ASK = /\b(fix(?:es|ed|ing)?|debug(?:s|ged|ging)?|repair|troubleshoot|diagnose|root cause|investigate why|figure out why|find out why)\b/i
// Asking for something new, with nothing reported broken.
const FEATURE_ASK = /^(please |pls |can you |could you |would you |i want |i'?d like |we need |let'?s |lets )?(add|build|make|create|implement|design|write|introduce|support|enable|allow|show|put|turn|rename|move|change|update|replace|redesign|restyle|translate|document|generate|set ?up)\b/i
// Words that mark a fix-flavoured feature ask ("add error handling", "show an error message") as a feature.
const FEATURE_ONLY = /\b(add|build|make|create|implement|show|display|write)\b[^.?!]{0,30}?\b(error (?:message|handling|page|state|screen)s?|crash report(?:er|ing|s)?|bug report(?:er|ing|s)?|retry|fallback)\b/gi

export function problemKind(raw: string): ProblemKind {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return 'none'
  // "add error handling", "show an error message": a feature that mentions errors. The rest decides.
  const rest = text.replace(FEATURE_ONLY, ' ')
  if (PROBLEM_WORDS.test(rest) || FIX_ASK.test(rest)) return 'problem'
  return FEATURE_ASK.test(text) || rest !== text ? 'feature' : 'none'
}

export const isProblemRequest = (text: string): boolean => problemKind(text) === 'problem'

// The prompt engineer's call: work only, and a problem by the words or by the engineer's own `problem`
// answer (when the words don't clearly say it's a feature). Questions and chat never get one.
export function rootCauseOf(intent: 'work' | 'question' | 'chat', original: string, modelSaid?: boolean): boolean {
  if (intent !== 'work') return false
  const kind = problemKind(original)
  if (kind === 'problem') return true
  return modelSaid === true && kind !== 'feature'
}

// ---- The card's "5 Whys" tick box ----
// Next to Research first, QQloop and Concept review. It starts as the engineer's own call (the brief's
// `rootCauseAnalysis` problem flag, set by rootCauseOf above) and is the owner's to flip: unticked skips the
// 5 Whys (no line, no directive, no model raise); ticked on a request that isn't a problem forces it.
// Questions and chat never get one. Stored as EngineerAnswers.fiveWhys (unset: follow the engineer).

export const FIVE_WHYS_LABEL = '5 Whys'
export const FIVE_WHYS_TOOLTIP =
  '5 Whys: before the first change, the worker works out why it happens, with evidence, and shows you a "What we found" card. ' +
  'Ticked for problems; untick to skip it, or tick it on anything else to force it. It needs a stronger worker model.'

export function fiveWhysOf(
  answers: { fiveWhys?: boolean } | undefined,
  result: { intent?: 'work' | 'question' | 'chat'; rootCauseAnalysis?: boolean } | undefined
): boolean {
  if (!result || (result.intent && result.intent !== 'work')) return false
  return typeof answers?.fiveWhys === 'boolean' ? answers.fiveWhys : result.rootCauseAnalysis === true
}

// ---- The confirmed brief's line ----

export const ROOT_CAUSE_LABEL = 'Root cause first (5 Whys)'
export const ROOT_CAUSE_MARK = `${ROOT_CAUSE_LABEL}: on.`
export const ROOT_CAUSE_LINE =
  `${ROOT_CAUSE_MARK} This is a problem request. Evani.App gives the first worker for it the 5 Whys directive and at least Opus 5.5 high ` +
  '(gpt-6.1-sol high on an OpenAI account). Its card is information only: it never waits for the user, and you do not need to relay comments on it.'

// Whether a confirmed request (its saved text) has the line. The user's own words (inside <original>)
// don't count, so quoting the label in a message never switches it on.
export function rootCauseFlagged(requestText: string | null | undefined): boolean {
  const text = String(requestText ?? '')
  const start = text.indexOf('<original>\n')
  const end = start >= 0 ? text.indexOf('\n</original>', start) : -1
  const outside = start >= 0 && end >= 0 ? text.slice(0, start) + text.slice(end) : text
  return outside.split('\n').some((line) => line.startsWith(ROOT_CAUSE_MARK))
}

// ---- The worker's directive ----

// The directive's words are the Bible's (WORK-19, src/shared/bible/work.ts).
export { FIVE_WHYS_HEAD, FIVE_WHYS_DIRECTIVE }
export const hasFiveWhysDirective = (prompt: string | null | undefined): boolean => String(prompt ?? '').includes(FIVE_WHYS_HEAD)

export function withFiveWhysDirective(prompt: string): string {
  const p = String(prompt ?? '')
  if (hasFiveWhysDirective(p)) return p
  return `${p.replace(/\s+$/, '')}\n\n${FIVE_WHYS_DIRECTIVE}`
}

// ---- Which model runs it ----
// Claude: at least Opus at high effort. A pick at or above it (Opus or Fable at high, extra-high or Max:
// Fable is the stronger model) is kept as asked; only a weaker one is raised to opus-high (opus-xhigh when
// only that is on). Before 2026-11-10 only opus-high and opus-xhigh counted, so a chosen fable-xhigh was
// swapped down to opus-high. With neither floor worker in the project's roster (Opus switched off, or not
// allowed here) it stays as it was: turned-off models are never used, and the work never moves to OpenAI
// or Evani Cloud by itself.

export const FIVE_WHYS_FLOOR = ['opus-high', 'opus-xhigh'] as const
const AT_OR_ABOVE_FLOOR = /^(opus|fable)-(high|xhigh|max)$/
export const meetsFiveWhysFloor = (worker: string): boolean => AT_OR_ABOVE_FLOOR.test(String(worker ?? '').trim())

export interface FloorPick {
  worker: string
  raised: boolean
  unavailable?: true // no Opus high or extra-high worker is on in this project: it runs as asked
}

export function fiveWhysWorker(requested: string, roster: readonly Pick<Worker, 'name'>[]): FloorPick {
  const asked = String(requested ?? '').trim()
  const has = (name: string) => roster.some((w) => w.name === name)
  if (meetsFiveWhysFloor(asked) && has(asked)) return { worker: asked, raised: false }
  const floor = FIVE_WHYS_FLOOR.find(has)
  if (floor) return { worker: floor, raised: floor !== asked }
  return { worker: asked, raised: false, unavailable: true }
}

// Codex: the Sol family (the middle model) at high effort or more, never Astra. A Sol model already
// asked for is kept; otherwise the newest Sol model the account offers that is on. `allowed` says
// whether a model id may be used (Settings › Models); none on: as asked. `models`: the account's models with
// Settings › Models applied (availableModels), so their efforts are the ones switched on.
export const CODEX_FIVE_WHYS_FAMILY = 'Sol'
const SOL = /(^|[-_.])sol($|[-_.])/i
export const isSolModel = (id: string): boolean => SOL.test(String(id ?? ''))
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function fiveWhysCodex(models: readonly CodexModel[], asked: string | undefined, effort: string | undefined, allowed: (id: string) => boolean): { model?: string; effort?: string; raised: boolean; unavailable?: true } {
  const want = String(asked ?? '').trim()
  const sols = codexWorkerModels(models).filter((m) => isSolModel(m.id) && !isAstraModel(m.id) && allowed(m.id))
  const keep = want && isSolModel(want) ? sols.find((m) => m.id.toLowerCase() === want.toLowerCase()) : undefined
  const model = keep ?? sols[0] // newest first
  if (!model) return { ...(want ? { model: want } : {}), ...(effort ? { effort } : {}), raised: false, unavailable: true }
  const takes = (e: string) => !model.efforts?.length || model.efforts.includes(e)
  const rank = EFFORT_RANK.indexOf(String(effort ?? ''))
  const high = rank >= EFFORT_RANK.indexOf('high') && takes(String(effort)) ? String(effort) : ['high', 'xhigh', 'max'].find(takes) ?? effort
  return { model: model.id, ...(high ? { effort: high } : {}), raised: model.id !== want || high !== effort }
}

// ---- The card ----

// How sure the worker is about a why, and whether it saw it (measured) or reasoned it (inferred).
export type WhyBasis = 'measured' | 'inferred'
export type Certainty = 'high' | 'medium' | 'low'
export const CERTAINTIES: readonly Certainty[] = ['high', 'medium', 'low']
export const WHY_BASES: readonly WhyBasis[] = ['measured', 'inferred']
export const EVIDENCE_KINDS = ['file', 'log', 'record', 'output'] as const
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number]

export interface EvidenceItem {
  kind: EvidenceKind // file: a path in the project; log: a log line; record: a record id; output: a test or command output
  ref: string // the path, line, id or output
  lines?: string // file only: the line number(s), like "42" or "120-135"
}

export interface WhyProof {
  basis: WhyBasis
  certainty: Certainty
  evidence: EvidenceItem[] // measured: at least one; inferred: may be empty
  reason?: string // inferred: why it is a reasoned step and not something seen
}

export interface RootCauseBranch {
  whys: string[] // the answers to "Why?", from what the user sees down to the cause (1 to MAX_WHYS)
  questions?: string[] // the Why questions, one per answer. Absent on reports saved in the older shape (they show their list as it was)
  root: string // the root cause it reached
  proofs?: WhyProof[] // one per why, same order. Absent on cards saved before evidence was required
  rootProof?: { basis: WhyBasis; certainty: Certainty } // the root cause: the last why's basis, the lowest certainty on the way
}

// What the worker checked after its fix: shown as "verified" only with the output it checked.
export interface RootCauseVerification {
  result: 'passed' | 'failed'
  summary: string // plain words
  evidence: EvidenceItem[] // at least one
}

export interface RootCauseCard {
  id: string
  projectId: string
  agentId: string // the worker that posted it: the comment box sends to its thread
  worker: string // that thread's title
  title: string // FIVE_WHYS_TITLE
  faultTitle?: string // the report's own short title (the layout's heading); absent on older reports
  impact?: string // one sentence: what the problem blocks or costs; absent on older reports
  problem: string
  branches: RootCauseBranch[] // 1 to MAX_CAUSES
  fix: string // what it is doing about it, or once applied, what changed
  fixApplied?: boolean // the fix is made (absent: only planned)
  verification?: RootCauseVerification // absent: not yet checked
  replyNeeded?: boolean // absent: no reply needed
  details?: string // technical detail, shown only under the closed Details section
  requestKey?: string // the originating prompt it belongs to (a prompt can have several tasks, each with its own card)
  taskKey?: string // the task that owns it: its worker, and every worker that carries the task on, may update it; absent on older cards
  at: number
  updatedAt?: number // the last time its worker updated it
}

export interface RootCauseInput {
  fault_title?: unknown
  impact?: unknown
  problem?: unknown
  causes?: unknown
  planned_fix?: unknown
  fix_applied?: unknown
  verification?: unknown
  reply_needed?: unknown
  details?: unknown
}

export const ROOT_CAUSE_LIMITS = { faultTitle: 90, impact: 280, problem: 400, question: 200, why: 240, root: 300, fix: 500, summary: 400, details: 2000, ref: 600, reason: 400, evidencePerWhy: 4 }

const flat = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
const given = (v: unknown): boolean => v !== undefined && v !== null

const LINES = /^\d+(?:\s*[-–]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-–]\s*\d+)?)*$/
const certaintyRank = (c: Certainty): number => CERTAINTIES.indexOf(c)

export interface FiveWhysOptions {
  // Whether a file path the worker cited exists in the project. The desk passes a cheap stat; without it
  // the paths are not looked up (the shape checks still run).
  fileExists?: (ref: string) => boolean
}

export type FiveWhysCheck =
  | {
      ok: true
      problem: string
      faultTitle: string
      impact: string
      branches: RootCauseBranch[]
      fix: string
      fixApplied: boolean
      verification?: RootCauseVerification
      replyNeeded: boolean
      details?: string
    }
  | { ok: false; problems: string[] }

// What a why needs, said to the worker when it sends bare text.
const WHY_SHAPE = 'give each why as {question: "Why …?", why: the short answer, basis: "measured" or "inferred", certainty: "high", "medium" or "low", evidence: [{kind, ref, lines}], reason}'

const evidenceLine = (e: EvidenceItem): string => `${e.kind}: ${e.ref}${e.lines ? `:${e.lines}` : ''}`

// A list of evidence, checked. Problems are worded for the worker.
function checkEvidence(what: string, raw: unknown, opts: FiveWhysOptions, problems: string[]): EvidenceItem[] {
  const evidence: EvidenceItem[] = []
  const rawEvidence: any[] = Array.isArray(raw) ? raw : raw ? [raw] : []
  if (rawEvidence.length > ROOT_CAUSE_LIMITS.evidencePerWhy) problems.push(`${what} has ${rawEvidence.length} evidence entries; keep the best ${ROOT_CAUSE_LIMITS.evidencePerWhy}`)
  for (const e of rawEvidence.slice(0, ROOT_CAUSE_LIMITS.evidencePerWhy)) {
    const kind = flat(e?.kind).toLowerCase() as EvidenceKind
    let ref = flat(e?.ref)
    let lines = flat(e?.lines)
    if (!(EVIDENCE_KINDS as readonly string[]).includes(kind)) {
      problems.push(`${what} has evidence with no kind: use file, log, record or output`)
      continue
    }
    if (!ref) {
      problems.push(`${what} has ${kind} evidence with nothing in ref`)
      continue
    }
    if (ref.length > ROOT_CAUSE_LIMITS.ref) {
      problems.push(`${what} has evidence of ${ref.length} characters; keep each entry to ${ROOT_CAUSE_LIMITS.ref}`)
      continue
    }
    if (kind === 'file') {
      const m = !lines ? /^(.*?):(\d+(?:\s*[-–]\s*\d+)?)$/.exec(ref) : null // "src/a.ts:12-30"
      if (m) {
        ref = m[1]
        lines = m[2]
      }
      if (!lines || !LINES.test(lines)) {
        problems.push(`${what} cites the file "${ref.slice(0, 80)}" without line numbers (lines like "42" or "120-135")`)
        continue
      }
      if (opts.fileExists && !opts.fileExists(ref)) {
        problems.push(`${what} cites a file that does not exist in the project: "${ref.slice(0, 120)}". Check the path and cite only files you opened`)
        continue
      }
    }
    evidence.push({ kind, ref, ...(kind === 'file' ? { lines } : {}) })
  }
  return evidence
}

// One why's proof (basis, certainty, evidence, reason), checked.
function checkProof(what: string, w: any, opts: FiveWhysOptions, problems: string[]): WhyProof | null {
  const basis = flat(w?.basis).toLowerCase()
  const certainty = flat(w?.certainty).toLowerCase()
  const basisOk = (WHY_BASES as readonly string[]).includes(basis)
  const certaintyOk = (CERTAINTIES as readonly string[]).includes(certainty)
  if (!basisOk) problems.push(`${what} needs a basis: "measured" (you saw it) or "inferred" (you reasoned it)`)
  if (!certaintyOk) problems.push(`${what} needs a certainty: high, medium or low`)
  const evidence = checkEvidence(what, w?.evidence, opts, problems)
  const reason = flat(w?.reason)
  if (reason.length > ROOT_CAUSE_LIMITS.reason) problems.push(`${what}'s reason is ${reason.length} characters; keep it to ${ROOT_CAUSE_LIMITS.reason}`)
  if (basis === 'measured' && !evidence.length) problems.push(`${what} is marked measured but has no evidence: add what you looked at, or mark it inferred with a reason`)
  if (basis === 'inferred' && !reason) problems.push(`${what} is marked inferred but has no reason: say why it is a reasoned step and what you could not see`)
  if (!basisOk || !certaintyOk) return null
  return { basis: basis as WhyBasis, certainty: certainty as Certainty, evidence, ...(reason ? { reason } : {}) }
}

// A report in the Why-question layout: every step has its question. Reports saved before it show their list as it was.
export const hasWhyQuestions = (b: Pick<RootCauseBranch, 'whys' | 'questions'>): boolean => !!b.questions && b.questions.length === b.whys.length && b.whys.length > 0
export const isWhysReport = (card: Pick<RootCauseCard, 'branches'>): boolean => card.branches.length > 0 && card.branches.every(hasWhyQuestions)

// What a report already says, when its worker updates it (the second share_root_cause call for the same report).
export type ReportSoFar = Pick<RootCauseCard, 'faultTitle' | 'impact' | 'problem' | 'branches' | 'fix' | 'fixApplied' | 'verification' | 'replyNeeded' | 'details'>
const UPDATE_FIELDS = ['fault_title', 'impact', 'problem', 'causes', 'planned_fix', 'fix_applied', 'verification', 'reply_needed', 'details'] as const

// The card's words, checked against the limits and the plain-words rule, and its evidence: every why has
// its Why question and says whether it was measured or inferred and how sure it is; a measured one has
// evidence, an inferred one a reason, and a cause resting on no evidence at all is refused. The status
// facts (fix applied, verification, reply needed) are only what the report really says: a verification
// needs the fix applied and the output that was checked. Nothing is cut silently: a card over a limit is
// refused with what to change, so the worker condenses it itself. With `soFar` (the report already posted)
// the parts the worker leaves out stay as they were and the parts it gives are checked and replace them.
export function checkFiveWhys(input: RootCauseInput, opts: FiveWhysOptions = {}, soFar?: ReportSoFar): FiveWhysCheck {
  const problems: string[] = []
  const plain = (what: string, value: string) => {
    for (const p of visibleTextProblems(value)) problems.push(`${what} ${p}: say it in plain words, and put technical detail in the evidence, reason or details fields`)
  }
  const sized = (what: string, value: string, max: number) => {
    if (!value) problems.push(`${what} is empty`)
    else if (value.length > max) problems.push(`${what} is ${value.length} characters; keep it to ${max}`)
    else plain(what, value)
  }
  const base = soFar && isWhysReport(soFar) ? soFar : undefined // an older-shape report is replaced by a whole new one
  if (base && !UPDATE_FIELDS.some((k) => given((input as Record<string, unknown>)[k]))) {
    return { ok: false, problems: ['Nothing to update: give what changed (fix_applied, planned_fix as what changed, verification, or any part of the report)'] }
  }
  const titleGiven = given(input.fault_title) || !base
  const faultTitle = titleGiven ? flat(input.fault_title) : base!.faultTitle ?? ''
  if (titleGiven) sized('The fault title', faultTitle, ROOT_CAUSE_LIMITS.faultTitle)
  const impactGiven = given(input.impact) || !base
  const impact = impactGiven ? flat(input.impact) : base!.impact ?? ''
  if (impactGiven) sized('The impact sentence', impact, ROOT_CAUSE_LIMITS.impact)
  const problemText = flat(input.problem)
  if (problemText) sized('The problem', problemText, ROOT_CAUSE_LIMITS.problem)
  const problem = problemText || (base && !impactGiven ? base.problem : impact)

  let branches: RootCauseBranch[]
  if (base && !given(input.causes)) branches = base.branches
  else {
    const raw = Array.isArray(input.causes) ? input.causes : []
    if (!raw.length) problems.push('Give at least one cause with its whys and root cause')
    if (raw.length > MAX_CAUSES) problems.push(`There are ${raw.length} causes; give at most ${MAX_CAUSES} (prefer one, and split only where the evidence really does)`)
    branches = []
    raw.slice(0, MAX_CAUSES).forEach((c: any, i: number) => {
      const n = raw.length > 1 ? ` ${i + 1}` : ''
      const items: any[] = (Array.isArray(c?.whys) ? c.whys : []).filter((w: unknown) => (typeof w === 'string' ? flat(w) : !!w))
      if (!items.length) problems.push(`Cause${n} has no whys`)
      if (items.length > MAX_WHYS) problems.push(`Cause${n} has ${items.length} whys; stop at ${MAX_WHYS}, or sooner once a why reaches something the app or project controls (never pad the chain to five)`)
      const whys: string[] = []
      const questions: string[] = []
      const proofs: WhyProof[] = []
      let complete = true
      items.slice(0, MAX_WHYS).forEach((w, j) => {
        const what = `Why ${j + 1}${n ? ` of cause${n}` : ''}`
        const answer = flat(typeof w === 'string' ? w : w?.why)
        sized(`${what}'s answer`, answer, ROOT_CAUSE_LIMITS.why)
        whys.push(answer)
        if (typeof w === 'string') {
          problems.push(`${what} is only text: ${WHY_SHAPE}`)
          complete = false
          return
        }
        const question = flat(w?.question)
        const asks = j ? `Why ${j}'s answer` : 'the problem the user sees'
        if (!question) problems.push(`${what} needs its question: a "Why …?" that asks why ${asks} is so`)
        else if (!/^why\b.*\?$/i.test(question)) problems.push(`${what}'s question must start with "Why" and end with "?" (it asks why ${asks} is so, not a statement)`)
        else sized(`${what}'s question`, question, ROOT_CAUSE_LIMITS.question)
        questions.push(question)
        const proof = checkProof(what, w, opts, problems)
        if (proof) proofs.push(proof)
        else complete = false
      })
      const root = flat(c?.root_cause ?? c?.root)
      sized(`The root cause${n}`, root, ROOT_CAUSE_LIMITS.root)
      if (complete && proofs.length && !proofs.some((p) => p.evidence.length)) {
        problems.push(`The root cause${n} rests only on inferred steps with no evidence at all: look at the code, a log, a record or a test or command output, and cite what you saw in at least one why`)
      }
      const proved = complete && proofs.length > 0
      // The root cause is as proven as the last why, and only as sure as the least sure why on the way.
      const rootProof = proved
        ? { basis: proofs[proofs.length - 1].basis, certainty: proofs.reduce((low, p) => (certaintyRank(p.certainty) > certaintyRank(low) ? p.certainty : low), proofs[0].certainty) }
        : undefined
      branches.push({ whys, questions, root, ...(proved ? { proofs, rootProof } : {}) })
    })
  }

  const fixGiven = given(input.planned_fix) || !base
  const fix = fixGiven ? flat(input.planned_fix) : base!.fix
  if (fixGiven) sized('The planned fix', fix, ROOT_CAUSE_LIMITS.fix)
  const fixApplied = given(input.fix_applied) ? input.fix_applied === true : base?.fixApplied === true
  if (base && fixApplied && !base.fixApplied && !given(input.planned_fix)) problems.push('The fix is now applied: rewrite planned_fix as what changed (in the past tense), so the card says what is true')

  let verification: RootCauseVerification | undefined = base?.verification
  if (given(input.verification)) {
    const v: any = input.verification
    const result = flat(v?.result).toLowerCase()
    if (result !== 'passed' && result !== 'failed') problems.push('The verification needs a result: "passed" or "failed"')
    const summary = flat(v?.summary)
    sized('The verification summary', summary, ROOT_CAUSE_LIMITS.summary)
    const evidence = checkEvidence('The verification', v?.evidence, opts, problems)
    if (!evidence.length) problems.push('The verification has no evidence: add the output of the check you ran (kind output), or leave verification out until you have run one')
    if (!fixApplied) problems.push('A verification needs the fix applied (fix_applied true): check the real fix, then report it')
    if ((result === 'passed' || result === 'failed') && evidence.length) verification = { result, summary, evidence }
  }
  const replyNeeded = given(input.reply_needed) ? input.reply_needed === true : base?.replyNeeded === true

  const details = given(input.details) ? (typeof input.details === 'string' ? input.details.replace(/\r\n/g, '\n').trim() : '') : base?.details ?? ''
  if (details.length > ROOT_CAUSE_LIMITS.details) problems.push(`details is ${details.length} characters; keep it to ${ROOT_CAUSE_LIMITS.details}`)
  if (problems.length) return { ok: false, problems: [...new Set(problems)].slice(0, 24) }
  return {
    ok: true,
    problem,
    faultTitle,
    impact,
    branches,
    fix,
    fixApplied,
    ...(verification && fixApplied ? { verification } : {}),
    replyNeeded,
    ...(details ? { details } : {})
  }
}

// ---- What the card shows ----

// Always five rows per cause; a row the report does not give is "Not yet established".
export const WHY_ROWS = MAX_WHYS
export const NOT_ESTABLISHED = 'Not yet established'
export const UNPROVEN_TAG = 'Likely, not proven'

export interface WhyRow {
  n: number
  established: boolean
  question?: string
  answer?: string
  unproven: boolean // an inferred step: it is tagged "Likely, not proven" and its link reads "Reasoning"
  evidence: string // the supporting output (kind: ref:lines per line), shown under the closed link
  reason: string // an inferred step's reason
}

export function whyRows(b: RootCauseBranch): WhyRow[] {
  const rows: WhyRow[] = []
  for (let i = 0; i < WHY_ROWS; i++) {
    const answer = b.whys[i]
    if (answer === undefined) {
      rows.push({ n: i + 1, established: false, unproven: false, evidence: '', reason: '' })
      continue
    }
    const p = b.proofs?.[i]
    rows.push({
      n: i + 1,
      established: true,
      question: b.questions?.[i],
      answer,
      unproven: p?.basis === 'inferred',
      evidence: (p?.evidence ?? []).map(evidenceLine).join('\n'),
      reason: p?.reason ?? ''
    })
  }
  return rows
}

export const evidenceLines = (items: readonly EvidenceItem[]): string => items.map(evidenceLine).join('\n')

// The step where a chain ended before the fifth, for the quiet line under its rows ("The root cause was reached at Why 3").
export const reachedAtWhy = (b: Pick<RootCauseBranch, 'whys'>): number | null => (b.whys.length > 0 && b.whys.length < WHY_ROWS ? b.whys.length : null)

// The strip's facts, from what the report says: the fix is planned or applied, the check has not run, passed or
// failed (passed only with the output that was checked), a reply is needed or not. An older report only ever
// said what it planned, so it reads "Fix planned · Not yet verified · No reply needed".
export interface RootCauseStatus {
  fix: 'planned' | 'applied'
  verification: 'not-yet' | 'passed' | 'failed'
  reply: boolean
}
type StatusFacts = Pick<RootCauseCard, 'fixApplied' | 'verification' | 'replyNeeded'>
export function rootCauseStatus(card: StatusFacts): RootCauseStatus {
  const checked = card.fixApplied === true && !!card.verification && card.verification.evidence.length > 0
  return { fix: card.fixApplied === true ? 'applied' : 'planned', verification: checked ? card.verification!.result : 'not-yet', reply: card.replyNeeded === true }
}
export interface StatusPart {
  text: string
  tone: 'plain' | 'ok' | 'bad' | 'wait'
}
export function rootCauseStatusParts(card: StatusFacts): StatusPart[] {
  const s = rootCauseStatus(card)
  return [
    s.fix === 'applied' ? { text: 'Fix applied', tone: 'plain' } : { text: 'Fix planned', tone: 'wait' },
    s.verification === 'passed' ? { text: 'Verification passed', tone: 'ok' } : s.verification === 'failed' ? { text: 'Verification failed', tone: 'bad' } : { text: 'Not yet verified', tone: 'wait' },
    s.reply ? { text: 'Reply needed', tone: 'wait' } : { text: 'No reply needed', tone: 'plain' }
  ]
}
export const rootCauseStatusLine = (card: StatusFacts): string => rootCauseStatusParts(card).map((p) => p.text).join(' · ')

// The evidence of a report in the older shape, as plain text for its closed Details section (technical: paths, lines, output).
export function rootCauseEvidenceText(card: Pick<RootCauseCard, 'branches'>): string {
  const out: string[] = []
  card.branches.forEach((b, i) => {
    if (!b.proofs?.length) return
    if (card.branches.length > 1) out.push(`Cause ${i + 1}:`)
    b.proofs.forEach((p, j) => {
      out.push(`Why ${j + 1} (${p.basis}, ${p.certainty} certainty)`)
      for (const e of p.evidence) out.push(`  - ${evidenceLine(e)}`)
      if (p.reason) out.push(`  - reason: ${p.reason}`)
    })
  })
  return out.join('\n')
}

// ---- A comment on the card ----

// What the worker gets (as the owner's own message: Evani.App adds the owner header).
export function rootCauseCommentText(words: string): string {
  return `Comment on your "${FIVE_WHYS_TITLE}" card: ${String(words ?? '').trim()}`
}

// The card in plain text (the phone's generic card, chat search and copies), in the card's own order.
export function rootCauseCardText(card: Pick<RootCauseCard, 'title' | 'problem' | 'branches' | 'fix'> & Partial<Pick<RootCauseCard, 'faultTitle' | 'impact' | 'fixApplied' | 'verification' | 'replyNeeded'>>): string {
  const whys = isWhysReport(card)
  const lines = [card.faultTitle || card.title, rootCauseStatusLine(card), whys && card.impact ? card.impact : `The problem: ${card.problem}`]
  card.branches.forEach((b, i) => {
    if (card.branches.length > 1) lines.push(`Cause ${i + 1}:`)
    if (hasWhyQuestions(b)) {
      for (const r of whyRows(b)) {
        if (!r.established) lines.push(`WHY ${r.n} — ${NOT_ESTABLISHED}`)
        else lines.push(`WHY ${r.n} — ${r.question}`, `${r.answer}${r.unproven ? ` (${UNPROVEN_TAG})` : ''}`)
      }
      const at = reachedAtWhy(b)
      if (at) lines.push(`The root cause was reached at Why ${at}.`)
    } else {
      if (card.branches.length === 1) lines.push('Why it happens:')
      b.whys.forEach((w, j) => lines.push(`${j + 1}. ${w}${b.proofs?.[j]?.basis === 'inferred' ? ` (${UNPROVEN_TAG})` : ''}`))
    }
    lines.push(`Root cause: ${b.root}`)
  })
  lines.push(`${whys ? `Corrective action (${card.fixApplied ? 'applied' : 'planned'})` : "What we're doing about it"}: ${card.fix}`)
  if (whys) lines.push(rootCauseStatus(card).verification === 'not-yet' ? 'Verification: not yet verified' : `Verification (${card.verification!.result}): ${card.verification!.summary}`)
  return lines.join('\n')
}
