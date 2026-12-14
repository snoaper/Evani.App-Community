// QQloop's two checks (docs/qqloop.md, docs/concepts/visual-review-qq-loop.md): code review (the QQ tick as it always
// behaved, with its analytical checks) and visual review (pictures and measured numbers only, no file access). One
// QQloop stage runs them: the helper and the reviewer agree per task which it needs (QQ-13, src/shared/qqMode.ts), and the
// owner's own choice on the card wins. Each check has its own reviewer, in Settings and on the brief card.
//
// Pure: no Electron, no zod, no files (the renderer imports it). What the card and Settings say lives here so
// both say the same thing; the rules these words stand for are in the Evani Bible (QQ-05 to QQ-07, QQ-13).

import type { QQMode, QQModeBy } from './qqMode'
import { QQ_LABEL } from './bible/names'
import { claudeSignInPending } from './accountPolicy'

export type QQReviewKind = 'code' | 'visual'
export const QQ_REVIEW_LABEL = QQ_LABEL
export const QQ_KIND_LABEL: Record<QQReviewKind, string> = { code: `${QQ_LABEL} code review`, visual: `${QQ_LABEL} visual review` }

// One chosen reviewer: which maker's engine, which connected account, which model.
export interface QQReviewerPick {
  engine: 'claude' | 'codex'
  account: string
  model: string
}

// settings.qqReview. Absent, or nothing set in it: both reviewers on Automatic (Code review as the QQ loop always
// chose; Visual review on another of your Claude models or accounts, never another company's AI).
export interface QQReviewSettings {
  // Retired 3 Nov 2026: the Visual review tick used to be offered only with this switch on. It is always offered now
  // (the owner couldn't find it); an old saved value is kept and ignored.
  visualOn?: boolean
  visual?: QQReviewerPick // unset: Automatic
  code?: QQReviewerPick // unset: Automatic, as the QQ loop always chose
}

export const qqReviewSettingsOf = (s: { qqReview?: QQReviewSettings } | null | undefined): QQReviewSettings => s?.qqReview ?? {}

export function cleanReviewerPick(v: unknown): QQReviewerPick | undefined {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  if ((o.engine !== 'claude' && o.engine !== 'codex') || typeof o.account !== 'string' || !o.account || typeof o.model !== 'string' || !o.model) return undefined
  return { engine: o.engine, account: o.account, model: o.model }
}

export function cleanReviewSettings(v: unknown): QQReviewSettings {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const visual = cleanReviewerPick(o.visual), code = cleanReviewerPick(o.code)
  return { ...(o.visualOn === true ? { visualOn: true } : {}), ...(visual ? { visual } : {}), ...(code ? { code } : {}) }
}

export const samePick = (a: QQReviewerPick | undefined, b: QQReviewerPick | undefined): boolean =>
  !!a && !!b && a.engine === b.engine && a.account === b.account && a.model === b.model

// ---- What a task has on (saved on its QQTask at Confirm & start, the only place it is issued) ----

// The task record's fields, on top of QQTask's. A task confirmed since QQ-13 has `negotiate` (QQloop agrees its checks
// with the helper) or `mode` (the owner chose them on the card); `visual` is then the visual reviewer, used only when the
// checks include it. A task saved between the 2 Nov split and QQ-13 has neither: its ticks set the checks (`code: false`,
// `visual`), read as fixed. One saved before the split has none of these: code review alone.
export interface QQTaskReviewFields {
  enabled: boolean
  original?: string
  code?: false // Code review left unticked while Visual review is on (absent: on when enabled)
  codeReviewer?: QQReviewerPick
  visual?: { reviewer: QQReviewerPick }
  negotiate?: true
  mode?: QQMode // the owner's own choice on the card
  visualTopic?: true // the card's call on a significant visual result (QQ-09), kept for the reviewer's reading
}

export interface QQReviews {
  code: boolean
  codeReviewer?: QQReviewerPick
  visual?: QQReviewerPick
  original?: string // the owner's own words: all a visual reviewer reads besides pictures and numbers
  negotiate?: true // QQloop agrees the checks with the helper at the first review (qqLoopCore.ts review)
  fixed?: { mode: QQMode; by: Extract<QQModeBy, 'owner' | 'saved'> } // set by the owner, or by a task saved before QQ-13
  visualTopic?: true
}

const modeOfTicks = (code: boolean, visual: boolean): QQMode => (code && visual ? 'both' : visual ? 'visual' : 'code')

export function qqReviewsOf(task: QQTaskReviewFields | undefined): QQReviews | undefined {
  if (!task || task.enabled !== true) return undefined
  const common = {
    ...(task.codeReviewer ? { codeReviewer: task.codeReviewer } : {}),
    ...(task.visual?.reviewer ? { visual: task.visual.reviewer } : {}),
    ...(typeof task.original === 'string' ? { original: task.original } : {}),
    ...(task.visualTopic === true ? { visualTopic: true as const } : {})
  }
  if (task.mode) return { code: task.mode !== 'visual', ...common, fixed: { mode: task.mode, by: 'owner' } }
  // Agreed at the first review: until then both checks are possible (a visual one only with a reviewer for it).
  if (task.negotiate === true) return { code: true, ...common, negotiate: true }
  const code = task.code !== false
  return { code, ...common, fixed: { mode: modeOfTicks(code, !!task.visual?.reviewer), by: 'saved' } }
}

// Which review runs next on a task. Code first, because its fixes change the pictures; then Visual. Neither is skipped.
export const qqFirstKind = (r: QQReviews | undefined): QQReviewKind => (r && !r.code && r.visual ? 'visual' : 'code')

// ---- A significant visual result: Visual review's tick starts ticked for it, and empty for everything else ----

// When it ticks itself is the owner's rule QQ-09 (src/shared/bible/stages.ts QQ_VISUAL_TICK_RULE; 4 Nov 2026, after the
// change-path job, a menu entry, a dialog and file moves, came through ticked because "menu" and "dialog" counted as
// visible). Only for work (never a question or a chat), decided in this order:
//   1. the prompt engineer's own call, `visible` (EngineerResult.visualCheck), asked the QQ-09 question and to say no
//      when unsure (src/main/promptEngineerCore.ts);
//   2. without one (older cards, a reply that left it out), the words of the owner's request and the brief's title and
//      goal: a word that names one of QQ-09's results (QQ_VISUAL_WORK_WORDS) ticks it; anything else, including
//      ordinary screen words (menu, dialog, button, settings, icon, layout, UI, screen) and a game on its own, leaves it
//      empty, because unclear is off. Zero tokens: no model is asked.
// The two lists below stay exported for older callers; QQ_HAS_A_LOOK_WORDS and QQ_BACKSTAGE_WORDS no longer decide.
export const QQ_VISUAL_WORK_WORDS = new RegExp(
  '\\b(?:' +
    [
      // a picture or image
      '(?<!(?:docker|disk|container|base|os|system|vm|iso) )images?', 'pictures?', 'photos?', 'photographs?', 'illustrations?', 'artwork',
      'drawings?', 'paintings?', 'posters?', 'wallpapers?', 'thumbnails?', 'concept art', 'key art', 'pixel art', 'sprites?', 'sprite ?sheets?',
      // a 3D model or render
      '3d (?:models?|meshes|mesh|assets?|art|props?|characters?|scenes?|environments?|renders?|rendering)', 'meshes', 'renders? of',
      '(?:a|the|final|new) renders?', 'turntables?', 'sculpt(?:s|ed|ing)?', 'rigg?(?:ed|ing)',
      // an animation, a motion video or a movie
      'animations?', 'animat(?:e|es|ed|ing)', 'motion (?:graphics?|videos?|design)', 'videos?', 'movies?', 'films?', 'trailers?',
      'cutscenes?', 'cinematics?', 'video clips?',
      // a texture or material
      'textures?', 'textured', 'texturing', 'shaders?', 'pbr', '(?:3d|pbr|surface|shader|blender|game) materials?', 'materials? (?:and|&) textures?',
      // a redesign of a whole screen
      '(?:redesign(?:s|ed|ing)?|overhaul(?:s|ed|ing)?|revamp(?:s|ed|ing)?|restyl(?:e|es|ed|ing)|makeover|new look(?: for)?) (?:of )?(?:(?:the|a|our|its|whole|entire|full|main|home) )*(?:[a-z-]+ ){0,2}(?:screens?|pages?|app|ui|interface|home ?page|website|site|dashboard|look)',
      '(?:whole|entire|full)[- ](?:screens?|pages?|app|ui|interface) (?:redesign|overhaul|revamp|restyle|makeover)',
      '(?:screens?|pages?|app|ui|interface|website|site|dashboard) (?:an? )?(?:complete |full |whole )?(?:new look|makeover|redesign|overhaul|revamp)'
    ].join('|') +
    ')\\b',
  'i'
)
// Things that have a look, said without what changes about them. Unclear, so they leave it off (QQ-09); kept for older callers.
export const QQ_HAS_A_LOOK_WORDS =
  /\b(?:games?|gameplay|scenes?|levels?|worlds?|maps?|characters?|players?|enemies|enemy|vehicles?|cars?|3d|2d|models?|water|sea|ocean|waves?|terrain|sky|camera|motion|vfx|particles?)\b/i
// The change is behind what is seen; kept for older callers.
export const QQ_BACKSTAGE_WORDS =
  /\b(?:saves?|saved|saving|save-?files?|save-?games?|loader|loads?|loading|logic|rules|data|database|db|json|schema|config(?:uration)?|serializ(?:e|er|ation)|build(?:s|ing)?|bundl(?:e|er|ing)|scripts?|tool(?:s|ing)?|tests?|testing|ci|pipeline|lint(?:er|ing)?|type-?check|parser|parsing|api|server|backend|network(?:ing)?|netcode|multiplayer|sync(?:ing)?|physics|collisions?|ai|pathfinding|scoring|economy|stats|tick rate|input|controls?|key ?binds?|audio|sound|music|sfx|crash(?:es|ing)?|memory|leaks?|performance|refactor(?:ing)?|dependenc(?:y|ies)|packages?|deploy(?:s|ing|ment)?|release|installer|updater|exporter|importer|migrat(?:e|ion)|logs?|logging)\b/i

export interface QQVisualInput { original?: string; title?: string; goal?: string; intent?: string; visualCheck?: boolean }

export function qqVisualWork(input: QQVisualInput): boolean {
  if (input.intent && input.intent !== 'work') return false
  if (typeof input.visualCheck === 'boolean') return input.visualCheck
  return QQ_VISUAL_WORK_WORDS.test([input.original, input.title, input.goal].filter(Boolean).join(' \n '))
}

// The tick as the card shows it and Confirm & start saves it: the person's own tick or cross, else the default above.
export const qqVisualReviewOf = (answers: { visualReview?: boolean } | undefined, input: QQVisualInput): boolean =>
  typeof answers?.visualReview === 'boolean' ? answers.visualReview && (!input.intent || input.intent === 'work') : qqVisualWork(input)

// ---- "Second" means a fresh reviewer: a new helper, a new thread, an empty context (QQ-10) ----

export interface QQBuilderIdentity { engine?: 'claude' | 'codex'; account?: string; model?: string }

// Every reviewer starts in a conversation of its own with nothing of the helper's in it (qqFreshSessionProblem below),
// so any maker, model and account is a second opinion; these only say how it differs, for the picker's label and
// Automatic's order. maker: another company's AI. model: another model from the same maker. account: the same model
// on another account. fresh: the same model on the same account, in a fresh conversation (allowed, never refused).
// unknown: which AI built it isn't known here.
export type QQSecondKind = 'maker' | 'model' | 'account' | 'fresh' | 'unknown'

const modelKey = (s: string) => s.toLowerCase().replace(/\[1m\]$/, '').replace(/[^a-z0-9]+/g, '').replace(/^claude/, '')
// "opus" (a worker's family) is the same model as "claude-opus-5-5"; "claude-opus-5" and "claude-opus-5-5" are not.
function sameModel(a: string, b: string): boolean {
  const x = modelKey(a), y = modelKey(b)
  if (x === y) return true
  const bare = (k: string) => /^[a-z]+$/.test(k)
  return (bare(x) && y.includes(x)) || (bare(y) && x.includes(y))
}

export function qqSecondKind(builder: QQBuilderIdentity, pick: Pick<QQReviewerPick, 'engine' | 'account' | 'model'>): QQSecondKind {
  if (builder.engine && builder.engine !== pick.engine) return 'maker'
  // Without its engine, a known model says which maker built it.
  if (!builder.engine && builder.model && /^(?:claude|opus|sonnet|haiku|fable)/i.test(builder.model) !== (pick.engine === 'claude')) return 'maker'
  if (!builder.model) return 'unknown' // the worker is left open: it can't be called "the same AI" yet
  if (!sameModel(builder.model, pick.model)) return 'model'
  if (!builder.account) return 'unknown'
  return builder.account === pick.account ? 'fresh' : 'account'
}

export const qqMakerName = (engine: QQReviewerPick['engine']): string => (engine === 'codex' ? 'OpenAI' : 'Claude')

export function qqSecondLabel(kind: QQSecondKind, engine: QQReviewerPick['engine']): string {
  switch (kind) {
    case 'maker': return 'A different maker’s AI'
    case 'model': return `A different ${qqMakerName(engine)} model`
    case 'account': return 'Same AI as the helper, another account, fresh conversation'
    case 'fresh': return 'Same AI as the helper, fresh conversation'
    default: return 'A fresh look'
  }
}

// The one thing that isn't a second opinion: a reviewer that would carry on the helper's own conversation.
export const QQ_REUSED_SESSION_REFUSAL = 'That reviewer would carry on the helper’s own conversation, so it wouldn’t be a fresh look. A review always starts in a new conversation of its own.'

// The reviewer session's options (Agent SDK): undefined when it starts empty, else the plain refusal. Resuming,
// continuing or forking a conversation, or naming one of the helper's own sessions, would hand it the helper's context.
export function qqFreshSessionProblem(options: Record<string, unknown> | null | undefined, helperSessions: readonly string[] = []): string | undefined {
  const o = options ?? {}
  const set = (k: string) => o[k] !== undefined && o[k] !== null && o[k] !== false && o[k] !== ''
  if (set('resume') || set('continue') || set('forkSession') || set('resumeSessionAt')) return QQ_REUSED_SESSION_REFUSAL
  if (typeof o.sessionId === 'string' && helperSessions.includes(o.sessionId)) return QQ_REUSED_SESSION_REFUSAL
  return undefined
}

// The refusal QQ review used before 5 Nov 2026 (same model on the same account), kept only so a review still held by
// it is recognised and run again (qqLoopControl.ts). Never shown for a new review.
export const QQ_RETIRED_SAME_REFUSAL = 'That’s the same AI on the same account as the helper, so it wouldn’t be a second opinion.'

// ---- The reviewers there are to choose from: only accounts already connected ----

export interface QQReviewerChoice extends QQReviewerPick {
  key: string
  accountLabel: string
  modelName: string
  usable: boolean
  why?: string // why it can't be chosen now, in plain words
  paidKey?: true // a Claude API-key account (pay per use): only the owner's own pick, never Automatic (accountPolicy.ts autoPickable)
}

export const reviewerPickKey = (p: QQReviewerPick): string => JSON.stringify([p.engine, p.account, p.model])
export function reviewerPickOfKey(key: string): QQReviewerPick | undefined {
  try {
    const [engine, account, model] = JSON.parse(key)
    return cleanReviewerPick({ engine, account, model })
  } catch {
    return undefined
  }
}

// `signIn`: the account's sign-in problem on record, if any (AccountInfo.signIn); `email`: set once it has been signed in
// here (accounts.ts, from `claude auth status`); `method`/`paidKey`: a Claude API-key account.
interface ClaudeAccountLike { id: string; label?: string; status?: string; signIn?: unknown; email?: string; method?: string; paidKey?: boolean }
interface OpenAiAccountLike { id: string; label?: string; status?: string; method?: string; models?: readonly { id: string; name?: string; displayName?: string }[] }

// A Claude account can review (code or pictures; every Claude model takes pictures in, even though none makes them) when
// it is signed in, or when its sign-in check hasn't answered yet (just after start-up, or Claude Code slow under load:
// shared/signInAlert.ts placementSignIn) for an account signed in here before, with no sign-in problem on record, as the
// Claude bundle starts work on it (accountPolicy.ts usable). Account 1 on a PC where Claude was never signed in (no email
// on record) is not offered while its check hasn't answered.
export const qqClaudeReady = (a: Pick<ClaudeAccountLike, 'status' | 'signIn' | 'email'>): boolean => a.status === 'signed-in' || (claudeSignInPending(a) && !!a.email)

export function qqReviewerChoices(o: {
  claude: readonly ClaudeAccountLike[]
  openai: readonly OpenAiAccountLike[]
  claudeModels: readonly { id: string; name: string }[]
  allowed?: (modelId: string) => boolean // Settings › Models' switches
}): QQReviewerChoice[] {
  const on = o.allowed ?? (() => true)
  const out: QQReviewerChoice[] = []
  for (const a of o.claude) {
    const ready = qqClaudeReady(a)
    const paid = a.method === 'api-key' || a.paidKey === true
    for (const m of o.claudeModels) {
      if (!on(m.id)) continue
      out.push({ engine: 'claude', account: a.id, model: m.id, key: reviewerPickKey({ engine: 'claude', account: a.id, model: m.id }), accountLabel: a.label || a.id, modelName: m.name, usable: ready, ...(ready ? {} : { why: `your ${a.label || a.id} account isn’t signed in` }), ...(paid ? { paidKey: true as const } : {}) })
    }
  }
  // Only a ChatGPT sign-in: no new login method, and never an API key that bills by use.
  for (const a of o.openai) {
    if (a.method !== 'subscription') continue
    const ready = a.status === 'connected'
    for (const m of a.models ?? []) {
      if (!on(m.id)) continue
      out.push({ engine: 'codex', account: a.id, model: m.id, key: reviewerPickKey({ engine: 'codex', account: a.id, model: m.id }), accountLabel: a.label || a.id, modelName: m.displayName || m.name || m.id, usable: ready, ...(ready ? {} : { why: `your ${a.label || a.id} account isn’t connected` }) })
    }
  }
  return out
}

export const qqChoiceLabel = (c: Pick<QQReviewerChoice, 'modelName' | 'accountLabel' | 'engine'>): string => `${c.modelName}, on ${c.engine === 'codex' ? `${c.accountLabel} (OpenAI)` : c.accountLabel}`

// Why this reviewer can't be picked for a task with this builder; undefined: it can. Only a plain sentence.
export function qqPickProblem(pick: QQReviewerPick | undefined, choices: readonly QQReviewerChoice[], builder: QQBuilderIdentity): string | undefined {
  if (!pick) return 'Pick who reviews it.'
  const c = choices.find((x) => x.key === reviewerPickKey(pick))
  if (!c) return 'That reviewer isn’t available any more: its account or model has gone. Pick another.'
  if (!c.usable) return `${qqMakerName(c.engine)} can’t be chosen: ${c.why}.`
  void builder // any model and account is a second opinion in a fresh conversation (QQ-10)
  return undefined
}

// What Confirm & start saves on the task (src/main/qqReviewChoices.ts gives it the world). Only the owner's ticks and picks on
// this confirmed card decide; wording never does. A pick that can't be used throws its plain reason, and the card stays open.
// One QQloop tick (QQ-13): with the card's checks left to QQloop it saves `negotiate` and a visual reviewer for when the
// checks include one (none to be had: the checks stay code only); the owner's own choice saves `mode`. An older card's
// `visualReview` tick still reads: ticked is code and visual (visual alone without the QQloop tick), unticked is code.
export function qqPicksOf(o: {
  answers: { qqMode?: unknown; visualReview?: boolean; visualReviewer?: unknown; codeReviewer?: unknown }
  settings: QQReviewSettings
  codeOn: boolean // the QQloop tick, as qqLoopOf read it
  isWork: boolean
  visualWork?: boolean // a significant visual result (qqVisualWork, QQ-09): the reviewer's reading counts it
  ownModel: boolean // a project on a model of the user's own: its reviews stay on that model, and it gets no visual review
  choices: () => readonly QQReviewerChoice[]
  builder: () => QQBuilderIdentity
}): QQTaskPicksOut {
  const asked = typeof o.answers.qqMode === 'string' && ['code', 'visual', 'both'].includes(o.answers.qqMode) ? (o.answers.qqMode as QQMode) : undefined
  const legacy: QQMode | undefined = typeof o.answers.visualReview === 'boolean' ? (o.answers.visualReview ? (o.codeOn ? 'both' : 'visual') : o.codeOn ? 'code' : undefined) : undefined
  const owner: QQMode | undefined = asked ?? legacy
  if (!o.codeOn && !owner) return {}
  // A project on a model of its own, or a question rather than work: code review only, as before the split.
  const visualAllowed = o.isWork && !o.ownModel
  if (!o.codeOn && !visualAllowed) return {} // an older visual-only tick on a question or an own-model project: no review
  const mode: QQMode | undefined = owner && !visualAllowed ? 'code' : owner
  const wantsVisual = mode ? mode !== 'code' : visualAllowed
  const picks: QQTaskPicksOut = mode ? { mode } : { negotiate: true }
  if (o.visualWork === true) picks.visualTopic = true
  // Code review: the card's pick, else Settings'; Automatic stays as it always was.
  const codePick = o.answers.codeReviewer === 'auto' ? undefined : cleanReviewerPick(o.answers.codeReviewer) ?? o.settings.code
  if (mode !== 'visual' && codePick) {
    const why = qqPickProblem(codePick, o.choices(), o.builder())
    if (why) throw new Error(`${QQ_KIND_LABEL.code}: ${why}`)
    picks.codeReviewer = codePick
  }
  if (wantsVisual) {
    // Visual review: the card's pick, else Settings', else Automatic (another of your Claude models or accounts).
    const chosen = o.answers.visualReviewer === 'auto' ? undefined : cleanReviewerPick(o.answers.visualReviewer) ?? o.settings.visual
    const pick = chosen ?? qqAutoVisualPick(o.choices(), o.builder())
    const why = qqPickProblem(pick, o.choices(), o.builder())
    // Left to QQloop, with nobody to look at pictures: code review only (the reviewer says so when it decides).
    if (why && !mode && !(o.answers.visualReviewer && o.answers.visualReviewer !== 'auto')) return picks
    if (why) throw new Error(`${QQ_KIND_LABEL.visual}: ${why === 'Pick who reviews it.' ? 'there’s no signed-in Claude account to review it. Pick who reviews it.' : why}`)
    picks.visual = { reviewer: pick! }
    if (mode === 'visual') picks.code = false
  }
  return picks
}

export interface QQTaskPicksOut {
  code?: false
  codeReviewer?: QQReviewerPick
  visual?: { reviewer: QQReviewerPick }
  negotiate?: true
  mode?: QQMode
  visualTopic?: true
}

// The list a picker shows for a builder: strongest kind first, the suggestion marked, the refused greyed with a reason.
export interface QQPickerEntry extends QQReviewerChoice {
  second: QQSecondKind
  secondLabel: string
  suggested: boolean
  blocked?: string
}

const KIND_ORDER: Record<QQSecondKind, number> = { maker: 0, model: 1, unknown: 2, account: 3, fresh: 4 }

export function qqPickerEntries(choices: readonly QQReviewerChoice[], builder: QQBuilderIdentity, kind: QQReviewKind): QQPickerEntry[] {
  const entries = choices.map((c): QQPickerEntry => {
    const second = qqSecondKind(builder, c)
    const blocked = !c.usable ? `${qqMakerName(c.engine)} can’t be chosen: ${c.why}.` : undefined
    return { ...c, second, secondLabel: qqSecondLabel(second, c.engine), suggested: false, ...(blocked ? { blocked } : {}) }
  })
  const order = entries.map((e, i) => ({ e, i })).sort((a, b) => Number(!!a.e.blocked) - Number(!!b.e.blocked) || KIND_ORDER[a.e.second] - KIND_ORDER[b.e.second] || a.i - b.i).map((x) => x.e)
  // A suggestion only (the owner's call which is best is unproven): another maker for Visual review on Claude's work.
  if (kind === 'visual') {
    const first = order.find((e) => !e.blocked && e.second === 'maker')
    if (first) first.suggested = true
  }
  return order
}

// The reviewer a card offers in place of a pick that can't run (QQ-07): the same model on another account first, then
// another Claude one (it keeps everything on the Claude accounts), then any. `entries`: those with room, the pick left out.
export function qqAlternativeOf<T extends QQReviewerPick>(entries: readonly T[], pick: QQReviewerPick): T | undefined {
  return entries.find((e) => e.engine === pick.engine && e.model === pick.model && e.account !== pick.account) ?? entries.find((e) => e.engine === 'claude') ?? entries[0]
}

// Visual review on Automatic (see QQ-07 for the order): a Claude account, which looks at pictures, never another
// company's AI, so nothing leaves your Claude accounts without your pick (SAFE-14), and never a pay-per-use API-key
// account (your own pick only). Undefined: no Claude account is signed in.
// `choices` null: not loaded yet (the card's first draw).
export function qqAutoVisualPick(choices: readonly QQReviewerChoice[] | null | undefined, builder: QQBuilderIdentity): QQReviewerPick | undefined {
  const best = qqPickerEntries((choices ?? []).filter((c) => c.engine === 'claude' && !c.paidKey), builder, 'visual').find((e) => !e.blocked)
  return best ? { engine: best.engine, account: best.account, model: best.model } : undefined
}

// ---- The card's plain statements ----

// What leaves the PC, and where. `pick` unset: Code review on Automatic, as it always chose.
export function qqSendsLine(kind: QQReviewKind, pick: Pick<QQReviewerPick, 'engine'> | undefined): string {
  if (kind === 'visual') {
    return pick?.engine === 'codex'
      ? 'Pictures and numbers from this task will be sent to OpenAI. Your code won’t be.'
      : 'Pictures and numbers from this task go to your Claude account for this review. Your code won’t be.'
  }
  if (!pick) return 'Your code and test results stay on your Claude accounts. Anything else asks you first.'
  return pick.engine === 'codex'
    ? 'Your code, test results and pictures from this task will be sent to OpenAI for this review.'
    : 'Your code, test results and pictures from this task go to your Claude account for this review.'
}

// What this choice gives up, said before it is confirmed. Only once Visual review is in play: with it off the card reads as it always has.
export function qqGivesUpLine(on: { code: boolean; visual: boolean }): string {
  const limits = 'Your automatic checks still run.'
  if (on.code && on.visual) return `Code review runs first, then visual review; the work stops once, and neither is skipped. Neither judges how it moves or feels, or sound. ${limits}`
  if (on.visual) return `No AI reads the code on this task. It can’t judge how it moves or feels, sound, controls or code. ${limits}`
  if (on.code) return `Nobody judges how it looks from pictures on this task. ${limits}`
  return ''
}

export const QQ_VISUAL_TIP = (rounds: number): string =>
  `A second AI looks at pictures of the finished work, with the measured numbers, and lists what looks wrong. The helper fixes it and the pictures are checked again, up to ${rounds} rounds. Off on every new task.`
export const QQ_CODE_TIP = (rounds: number): string =>
  `A separate reviewer reads the code changes and test results, and checks the work against what you asked. The helper fixes what it finds, up to ${rounds} rounds, stopping early when it passes. Uses more of your account's usage. Off on every new task.`
