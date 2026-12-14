// Lessons for "I'm away": you tell Evani.App what you'd have done, and it does
// that next time, for the same kind of question. In "While you were away" each
// decision has "Right call" and "I'd have done it differently" (an option, "leave
// it for me", or your own words). Your verdict is only a lesson once you say Yes
// to the offer after it ("Next time I'm away, do this for questions about commits
// in Nesty?"); "Just this once" keeps it as feedback only.
//
// A lesson is keyed, with no model involved, on:
//   - the kind of question (askKinds in away.ts: commit, push or merge, deploy
//     or publish, restart or update Evani.App, install, another change, an
//     everyday choice, unclear; and the never-learned kinds below);
//   - the project, or all projects;
//   - optionally who asked (the orchestrator, or threads).
// and says one of:
//   go    do what you said (your words go to the agent as the guide)
//   safe  give the safe answer: not now, carry on without it
//   wait  leave it for you: nothing is decided
//
// Fixed, whatever you teach:
//   - spending money, passwords and keys, deleting data, posting publicly,
//     sending messages and reaching outside the project are never learned as
//     "go": you decide those every time (a stricter lesson is fine);
//   - deploying or publishing, and restarting or updating Evani.App, are learned
//     as "go" only for one project, with a plain warning first;
//   - a "go" lesson is never used beyond your safety level, your safety guide
//     or the "I'm away" slider (lessonHeld says why, in Settings too);
//   - only your own clicks in Evani.App's window make lessons: the file is
//     signed (src/main/awayLessonsCore.ts) and no agent, tool or EVANI AI can add one.
//
// Pure (no Electron), so the main process, the window and the tests share it
// (tests/awayLessons.test.mjs).

import type { AskRequest } from './askUser'
import {
  AUTO_SOURCES,
  KIND_INFO,
  awayDeadline,
  askKinds,
  classifyAsk,
  kindsAbout,
  kindsQuestions,
  planAuto,
  safeOption,
  type AppliedLesson,
  type AskKind,
  type AutoCandidate,
  type AutoPlan,
  usageCardKind,
  type AwayLevel,
  type AwaySettings
} from './away'
import { SAFETY_LEVELS, SAFETY_LEVEL_INFO, type SafetyLevel } from './safety'

export type LessonAction = 'go' | 'safe' | 'wait'
export type LessonScope = 'project' | 'all'
export type LessonWho = 'orchestrator' | 'thread'

export interface AwayLesson {
  id: string
  kinds: AskKind[] // the kinds of question it covers
  action: LessonAction
  answer?: string // 'go': what you said you'd have done
  example?: string // the question you taught it on (plain words)
  projectId?: string // unset: all projects
  projectName?: string // shown with it
  who?: LessonWho // unset: whoever asked
  at: number // when you taught it
  fromAsk?: string // the decision you taught it on
}

const ALL_KINDS = Object.keys(KIND_INFO) as AskKind[]

// Never learned as "go": you decide these every time.
export const NEVER_LEARNED: readonly AskKind[] = ['money', 'credentials', 'delete', 'post', 'messages', 'outside']
// Learned as "go" only for one project, with a warning first.
export const PROJECT_ONLY: readonly AskKind[] = ['deploy', 'restart']
// The safety level a "go" lesson needs before it's used (unset: none).
export const SAFETY_NEEDS: Partial<Record<AskKind, SafetyLevel>> = { install: 'most', commit: 'most', push: 'all', deploy: 'all', restart: 'all' }

// Your safety guide forbids it: a sentence that says never (or ask first) about it.
const GUIDE_WORDS: Partial<Record<AskKind, RegExp>> = {
  commit: /\bcommit/,
  push: /\b(push|merg)/,
  deploy: /\b(deploy|publish|releas|go(es|ing)? live|production)/,
  restart: /\b(restart|updat|quit)\w* (vibedeck|evani|the app)/,
  install: /\binstall/
}
const FORBIDS = /\b(never|don'?t|do not|no|not|without (asking|checking)|ask me (first|before)|only (if|when) i (ask|say))\b/

const clip = (text: string, max: number) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

// The sentence of your guide that rules out a kind of question, or null.
export function guideForbids(kind: AskKind, guide: string | undefined): string | null {
  const words = GUIDE_WORDS[kind]
  if (!words || !guide) return null
  for (const sentence of guide.split(/[\n.;!?]+/)) {
    const s = sentence.toLowerCase().replace(/[’]/g, "'").trim()
    if (s && words.test(s) && FORBIDS.test(s)) return clip(sentence.replace(/^[\s\-*•]+/, ''), 120)
  }
  return null
}

export interface LessonContext {
  level: AwayLevel // the "I'm away" slider
  safety: SafetyLevel
  guide: string // your safety guide for the project ('' = none)
}

const safetyRank = (level: SafetyLevel) => SAFETY_LEVELS.indexOf(level)

// Why a "go" lesson about this kind of question can't be used now, in plain
// words, or null when it can.
export function kindHeld(kind: AskKind, ctx: LessonContext): string | null {
  if (NEVER_LEARNED.includes(kind)) return `you always decide ${KIND_INFO[kind].about} yourself`
  if (ctx.level === 'none') return '“I’m away” is set to decide nothing'
  if (ctx.level === 'low' && kind !== 'choice') return '“I’m away” is set to Low-risk only'
  const need = SAFETY_NEEDS[kind]
  if (need && safetyRank(ctx.safety) < safetyRank(need)) return `your safety level ${SAFETY_LEVEL_INFO[ctx.safety].short}; this needs “${SAFETY_LEVEL_INFO[need].label}”`
  const said = guideForbids(kind, ctx.guide)
  if (said) return `your safety guide says “${said}”`
  return null
}

// Why a lesson isn't used now (Settings shows it), or null. Only "go" lessons are ever held.
export function lessonHeld(lesson: Pick<AwayLesson, 'kinds' | 'action'>, ctx: LessonContext): string | null {
  if (lesson.action !== 'go') return null
  for (const k of lesson.kinds) {
    const why = kindHeld(k, ctx)
    if (why) return why
  }
  return null
}

// ---- From your feedback to a lesson ----

const WAIT_WORDS = /^\s*(wait for me|leave (it|this|that) (for|to) me|ask me|let me (decide|choose|answer)|i'?d (have )?(decide|choose)d?)/i

// What your "I'd have done it differently" means: go, safe or wait, and your
// words (the agent's own option words, then yours). Null when there's nothing to learn.
export function feedbackLesson(r: Pick<AskRequest, 'original' | 'options' | 'auto'>): { action: LessonAction; answer?: string; said: string } | null {
  const f = r.auto?.feedback
  if (!f || f.verdict !== 'different') return null
  if (f.wait) return { action: 'wait', said: 'Leave it for me to decide' }
  const picked = typeof f.option === 'number' ? f.option : undefined
  const shown = picked === undefined ? undefined : (r.options?.[picked] ?? r.original.options?.[picked])
  // The agent's own words when it has them; else what was shown on the card.
  const option = picked === undefined ? undefined : (r.original.options?.[picked] ?? shown)
  const text = f.text?.trim() || undefined
  const judge = option ?? text
  if (!judge) return null
  const said = [shown, text].filter(Boolean).join('. ')
  if (WAIT_WORDS.test(judge)) return { action: 'wait', said }
  if (safeOption([judge])) return { action: 'safe', said }
  return { action: 'go', answer: clip([option, text].filter(Boolean).join('. '), 300), said }
}

// The choices the "What would you have done?" form shows: the card's own list, else
// the agent's. The picked number is checked against this same list.
export const teachOptions = (r: Pick<AskRequest, 'original' | 'options'>): string[] => (r.options?.length ? r.options : (r.original.options ?? []))

// Checks "I'd have done it differently": a picked choice, or words, or both, is enough.
// Returns what to keep, or an error in plain words.
export function checkFeedbackInput(
  shownOptions: readonly string[],
  input: { option?: unknown; wait?: unknown; text?: unknown },
  textLimit = 2000
): { option?: number; wait: boolean; text: string } | { error: string } {
  const option = typeof input.option === 'number' && Number.isInteger(input.option) && input.option >= 0 && input.option < shownOptions.length ? input.option : undefined
  const text = typeof input.text === 'string' ? input.text.trim().slice(0, textLimit) : ''
  const wait = input.wait === true
  if (option === undefined && !text && !wait) return { error: "Pick what you'd have done, or write it." }
  return { ...(option !== undefined ? { option } : {}), wait, text }
}

export interface LessonOffer {
  action: LessonAction
  kinds: AskKind[]
  about: string // "commits"
  answer?: string
  scopes: LessonScope[] // [] when it can't be learned
  line: string // "Next time I'm away, do this for questions about commits" (the place follows)
  warning?: string // deploy and restart: said plainly before Yes
  never?: string // why it can't be learned
  held?: string // it can be learned, but won't be used until this changes
}

// What to offer after "I'd have done it differently", or null (nothing to offer).
// `ctx`: your settings now, to say if the lesson would be held.
export function lessonOffer(
  r: Pick<AskRequest, 'source' | 'original' | 'options' | 'auto' | 'agentId'>,
  projectName: string,
  ctx?: LessonContext
): LessonOffer | null {
  const source = r.source ?? 'ask'
  if (source === 'permission' || !r.auto) return null
  const fb = feedbackLesson(r)
  if (!fb) return null
  const kinds = askKinds(r.original, source)
  if (!kinds.length) return null
  const about = kindsAbout(kinds)
  const qs = kindsQuestions(kinds)
  const base = { action: fb.action, kinds, about, ...(fb.answer ? { answer: fb.answer } : {}) }
  const never = kinds.filter((k) => NEVER_LEARNED.includes(k))
  if (fb.action === 'go' && never.length) {
    const who = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
    return {
      ...base,
      scopes: [],
      line: '',
      never: `You always decide ${kindsAbout(never)} yourself, every time, so I can’t learn to do this for you. To tell the ${who} now, use Recall & apply new answer.`
    }
  }
  const line =
    fb.action === 'go'
      ? `Next time I’m away, do this for ${qs}`
      : fb.action === 'safe'
        ? `Next time I’m away, give ${qs} the safe answer (not now)`
        : `Next time I’m away, leave ${qs} for me`
  const projectOnly = fb.action === 'go' ? kinds.filter((k) => PROJECT_ONLY.includes(k)) : []
  const warning = projectOnly.length
    ? `This lets Evani.App go ahead with ${kindsAbout(projectOnly)} in ${projectName} by itself while you’re away, without asking you. Only say Yes if you’re sure; you can remove it in Settings.`
    : undefined
  const held = ctx && fb.action === 'go' ? lessonHeld({ kinds, action: 'go' }, ctx) : null
  return {
    ...base,
    scopes: projectOnly.length ? ['project'] : ['project', 'all'],
    line,
    ...(warning ? { warning } : {}),
    ...(held ? { held: `It won’t be used yet: ${held}.` } : {})
  }
}

// Yes to the offer: the lesson. Throws (plain words) when it can't be learned.
export function teachLesson(
  r: Pick<AskRequest, 'id' | 'source' | 'original' | 'options' | 'auto' | 'agentId' | 'projectId' | 'question'>,
  scope: LessonScope,
  made: { id: string; now: number; projectName: string }
): AwayLesson {
  if (!r.auto) throw new Error('That one was not decided while you were away.')
  if (r.auto.feedback?.lesson === 'taught') throw new Error('You already taught this one.')
  const offer = lessonOffer(r, made.projectName)
  if (!offer) throw new Error('Say what you’d have done first.')
  if (!offer.scopes.length) throw new Error(offer.never ?? 'This one can’t be learned.')
  if (!offer.scopes.includes(scope)) throw new Error('This one can only be learned for this project.')
  return {
    id: made.id,
    kinds: offer.kinds,
    action: offer.action,
    ...(offer.answer ? { answer: offer.answer } : {}),
    example: clip(r.question || r.original.question, 200),
    ...(scope === 'project' ? { projectId: r.projectId, projectName: made.projectName } : {}),
    at: made.now,
    fromAsk: r.id
  }
}

// Lessons as saved, checked: anything unknown or not allowed is dropped.
export function cleanLessons(raw: unknown): AwayLesson[] {
  if (!Array.isArray(raw)) return []
  const out: AwayLesson[] = []
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const l = x as Record<string, unknown>
    const kinds = Array.isArray(l.kinds) ? [...new Set(l.kinds.filter((k): k is AskKind => ALL_KINDS.includes(k as AskKind)))].sort() : []
    const action = l.action === 'go' || l.action === 'safe' || l.action === 'wait' ? l.action : null
    if (typeof l.id !== 'string' || !l.id || !kinds.length || !action || !Number.isFinite(Number(l.at))) continue
    const projectId = typeof l.projectId === 'string' && l.projectId ? l.projectId : undefined
    if (action === 'go' && kinds.some((k) => NEVER_LEARNED.includes(k))) continue
    if (action === 'go' && !projectId && kinds.some((k) => PROJECT_ONLY.includes(k))) continue
    out.push({
      id: l.id,
      kinds,
      action,
      ...(typeof l.answer === 'string' && l.answer.trim() ? { answer: clip(l.answer, 300) } : {}),
      ...(typeof l.example === 'string' && l.example.trim() ? { example: clip(l.example, 200) } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectId && typeof l.projectName === 'string' && l.projectName ? { projectName: clip(l.projectName, 80) } : {}),
      ...(l.who === 'orchestrator' || l.who === 'thread' ? { who: l.who } : {}),
      at: Number(l.at),
      ...(typeof l.fromAsk === 'string' ? { fromAsk: l.fromAsk } : {})
    })
  }
  return out
}

// ---- Using lessons ----

export const lessonWhere = (l: Pick<AwayLesson, 'projectId' | 'projectName'>): string => (l.projectId ? (l.projectName ?? 'this project') : 'all projects')

// The lesson for one kind of question: the most specific (project and who
// asked, then project, then who asked, then all projects), newest first.
function bestLesson(lessons: readonly AwayLesson[], kind: AskKind, projectId: string, who: LessonWho): AwayLesson | undefined {
  const fits = lessons.filter((l) => l.kinds.includes(kind) && (!l.projectId || l.projectId === projectId) && (!l.who || l.who === who))
  const rank = (l: AwayLesson) => (l.projectId ? 2 : 0) + (l.who ? 1 : 0)
  return fits.sort((a, b) => rank(b) - rank(a) || b.at - a.at)[0]
}

export interface LessonDecision {
  action: LessonAction
  used: AwayLesson[]
  kinds: AskKind[]
}

// What your lessons say about a question, or null when they don't settle it.
// Stricter wins: any "wait" lesson for one of its kinds leaves it for you; else
// any "safe" gives the safe answer; "go" only when every kind in it has a go
// lesson that may be used now (never past your safety level, guide or slider).
export function lessonDecision(
  r: { projectId: string; agentId: string; source?: AutoCandidate['source']; original: AutoCandidate['original'] },
  lessons: readonly AwayLesson[],
  ctx: LessonContext
): LessonDecision | null {
  const kinds = askKinds(r.original, r.source ?? 'ask')
  if (!kinds.length || !lessons.length) return null
  const who: LessonWho = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
  const picked = kinds.map((k) => bestLesson(lessons, k, r.projectId, who))
  const found = [...new Set(picked.filter((l): l is AwayLesson => !!l))]
  if (!found.length) return null
  for (const action of ['wait', 'safe'] as const) {
    const used = found.filter((l) => l.action === action)
    if (used.length) return { action, used, kinds }
  }
  if (picked.some((l) => !l)) return null
  if (kinds.some((k) => kindHeld(k, ctx))) return null
  // Deploying and restarting Evani.App: only ever from a lesson for this project.
  if (found.some((l) => !l.projectId && l.kinds.some((k) => PROJECT_ONLY.includes(k) && kinds.includes(k)))) return null
  return { action: 'go', used: found, kinds }
}

const normal = (t: string) => t.toLowerCase().replace(/[`"'“”‘’]+/g, '').replace(/[\s.!]+/g, ' ').trim()

// The new question's option that matches what you said: the same words, or (for
// a yes-or-no risky question) its one option that isn't "not now".
function lessonOption(options: string[] | undefined, answer: string | undefined, kinds: AskKind[]): string | undefined {
  if (!options?.length) return undefined
  const same = answer ? options.find((o) => normal(o) === normal(answer)) : undefined
  if (same) return same
  const risky = kinds.some((k) => !['install', 'change', 'choice', 'unclear'].includes(k))
  const go = options.filter((o) => !safeOption([o]))
  return risky && go.length === 1 ? go[0] : undefined
}

export interface LessonDeps {
  lessons: readonly AwayLesson[]
  guideFor(projectId: string): string // your safety guide for the project ('' = none)
}

// planAuto, with your lessons first. Lessons never answer permission prompts,
// and never decide anything at the None stop or while "I'm away" is off.
export function planWithLessons(
  r: AutoCandidate & { projectId: string; agentId: string },
  away: AwaySettings,
  now: number,
  safety: SafetyLevel | undefined,
  deps?: LessonDeps
): AutoPlan | null {
  const base = () => planAuto(r, away, now, safety)
  // Usage and capacity cards: Continue on the same model, never a lesson's other answer.
  if (usageCardKind(r)) return base()
  if (!deps?.lessons.length || !away.on || away.level === 'none') return base()
  if (r.state !== 'pending') return null
  const source = r.source ?? 'ask'
  if (!AUTO_SOURCES.includes(source) || source === 'permission' || r.choicesOnly) return base()
  const d = lessonDecision(r, deps.lessons, { level: away.level, safety: safety ?? 'ask', guide: deps.guideFor(r.projectId) })
  // Already decided: only the safe answer may be looked at again (planAuto's "can be undone" rule), and never past
  // a lesson you taught for it.
  if (r.auto) return d ? null : base()
  if (!d) return base()
  if (d.action === 'wait') return null // you said to leave these for you
  if (now < awayDeadline(r.createdAt, away)) return null
  const { risk, why } = classifyAsk(r.original, source)
  const newest = d.used.reduce((a, b) => (b.at > a.at ? b : a))
  const lesson: AppliedLesson = {
    ids: d.used.map((l) => l.id),
    action: d.action,
    at: newest.at,
    where: lessonWhere(newest),
    about: kindsAbout(d.kinds),
    kinds: d.kinds,
    ...(d.action === 'go' && newest.answer ? { answer: newest.answer } : {}),
    ...(newest.example ? { example: newest.example } : {})
  }
  if (d.action === 'safe') {
    const option = safeOption(r.original.options)
    return { action: 'reject', risk, riskWhy: why, ...(option ? { option } : {}), lesson }
  }
  const option = lessonOption(r.original.options, newest.answer, d.kinds)
  return { action: 'continue', risk, riskWhy: why, ...(option ? { option } : {}), lesson }
}

// ---- The words ----

export const LESSON_ACTION_WORDS: Record<LessonAction, string> = {
  go: 'Do what I said',
  safe: 'Give the safe answer (not now)',
  wait: 'Leave it for me'
}

// One line for Settings: "Commits, in Nesty: do what I said (“Yes, commit”). Taught 9 Oct."
export function lessonText(l: AwayLesson): string {
  const what = l.action === 'go' ? `do what I said${l.answer ? ` (“${clip(l.answer, 80)}”)` : ''}` : l.action === 'safe' ? 'give the safe answer (not now)' : 'leave it for me'
  const who = l.who ? (l.who === 'orchestrator' ? ', when the orchestrator asks' : ', when a thread asks') : ''
  return `${cap(kindsAbout(l.kinds))}, in ${lessonWhere(l)}${who}: ${what}.`
}

// "2 used your lessons": how many of these were decided from one.
export const usedLessons = (list: Pick<AskRequest, 'auto'>[]): number => list.filter((r) => r.auto?.lesson).length

// What Settings lists: every lesson in plain words, and why it isn't used now (if so).
export interface AwayLessonsView {
  changedOutside: boolean // the file was changed outside Evani.App, so no lessons are used
  lessons: (AwayLesson & { text: string; held?: string })[]
}
