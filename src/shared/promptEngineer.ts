// Vibe prompt engineer: turns a casual request ("add a pause thing so the car
// doesnt do the weird bounce") into a precise engineering brief that you
// confirm before the orchestrator hands it to agents. See
// src/main/promptEngineer.ts for the flow; this file is the plain logic shared
// by the main process, the UI and the tests (tests/promptEngineer.test.mjs).
// No runtime imports.

import type { Effort, ImageAttachment, SendMode, StepSize } from './types'
import { parseForwarded } from './handoff'
import { WORKERS, workerByName, workerFor, workerRunOf, type Worker, type WorkerModel } from './workers'
import { usable, type AccountReading } from './accountPolicy'
import { modelAllowed } from './modelToggles'
import { researchLine, type ResearchDecision } from './research'
import { qqLine } from './qqLoop'
import { qqChecksLine } from './bible/stages'
import { conceptLine } from './conceptReview'
import { ROOT_CAUSE_LINE } from './fiveWhys'
import { tmsLine, type TmsTarget } from './tmsSkill'
import { egmLine } from './egm'
import type { EmeshPick } from './emesh'
import { chipsText, type FileChip } from './dropFiles'

// ---- Types ----

export interface EngineerBrief {
  title: string // a few words
  goal: string
  inScope: string[]
  outOfScope: string[]
  areas: string[] // affected files, modules or systems, if they can be inferred
  acceptance: string[] // acceptance criteria
  constraints: string[]
}

export interface EngineerQuestion {
  id: string
  text: string
  options: string[] // suggested answers (may be empty)
  // The one option it recommends (exactly as written in `options`) and why, in a few plain words.
  // Optional: older saved rounds and questions without a suggestion have neither.
  recommended?: string
  recommendedWhy?: string
}

// "Ask before you start" (src/shared/addins.ts): a choice the worker will face, with
// the default it takes without stopping to ask. One that can't be undone (or goes
// outward) never has a default: the worker still stops and asks for it.
export interface EngineerChoice {
  text: string
  default?: string
  undoable: boolean
}

export const MAX_CHOICES = 3

// A casual phrase and the engineering term it was translated to.
export interface GlossaryEntry {
  casual: string
  term: string
  uses?: number // confirmed briefs that used it
  updatedAt?: number
}

// One engineer call's answer, cleaned up (see src/main/promptEngineerCore.ts).
export interface EngineerResult {
  intent: 'work' | 'question' | 'chat'
  restatement: string // "You want …"
  brief: EngineerBrief
  assumptions: string[]
  // Its own call on whether prior-art research is worth doing (missing on older cards: the
  // word-based guess in research.ts). When needed, "I'd research … first because …" is an assumption.
  research?: ResearchDecision
  // A problem request (something broken, an error, a regression): the worker runs a bounded 5 Whys
  // first and posts it as an information-only card (src/shared/fiveWhys.ts). Only ever true; missing on
  // older cards and on features, questions and chat.
  rootCauseAnalysis?: true
  // Does the work make a significant visual result (QQ-09: a picture, 3D model, animation, video, texture or a
  // whole-screen redesign; not menus, dialogs or unclear work)? The engineer's own call: Visual review's tick starts
  // from it (src/shared/qqReviewKinds.ts qqVisualWork). Work only; missing on older cards (then the words decide).
  visualCheck?: boolean
  // Detailed object building (the TMS skill, TOOL-32): the engineer's own call that the request is for one
  // non-living object, or a game that needs such objects made. The card's tick starts from it and is the owner's to
  // flip (src/shared/tmsSkill.ts tmsSkillOf). Only ever true; missing on older cards and when not selected.
  tmsSkill?: true
  // E.Mesh (TOOL-46, src/shared/emesh.ts): the engineer's category call for the job's 3D model (an id it was given, only
  // while E.Mesh may be offered on this PC), and the pick made from it (withEmesh). Missing when E.Mesh doesn't fit or is off.
  emeshCall?: string
  emesh?: EmeshPick
  questions: EngineerQuestion[]
  choices?: EngineerChoice[] // "Ask before you start" is on: at most MAX_CHOICES
  effort: Effort
  suggestedModel?: WorkerModel // the worker model it suggests (missing on cards from before it suggested one: Opus)
  size: StepSize
  glossary: GlossaryEntry[] // translations it used this time
}

// What one call cost.
export interface EngineerCost {
  model: string
  effort?: string // actual provider effort; saved preference remains EngineerEffort
  costUsd?: number
  tokens?: number // input + output, including cache
  ms?: number
  at: number
}

export function engineerCostLine(costs: EngineerCost[]): { text: string; title: string } | null {
  if (!costs.length) return null
  const usd = costs.reduce((s, c) => s + (c.costUsd ?? 0), 0)
  const tokens = costs.reduce((s, c) => s + (c.tokens ?? 0), 0)
  const ms = costs.reduce((s, c) => s + (c.ms ?? 0), 0)
  const k = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
  const priced = costs.filter((c) => c.costUsd !== undefined).length
  const money = priced === costs.length ? `$${usd.toFixed(3)}` : priced ? `$${usd.toFixed(3)} recorded · other cost unavailable` : 'cost unavailable'
  const usage = costs.every((c) => c.tokens !== undefined) ? `${k} tokens` : tokens ? `${k} recorded tokens` : 'tokens unavailable'
  return {
    text: `${costs.length > 1 ? `${costs.length} calls · ` : ''}${usage} · ${money}${ms ? ` · ${Math.round(ms / 1000)}s` : ''}`,
    title: costs.map((c, i) => `Call ${i + 1}: ${runLabel(c.model, c.effort)}, ${c.tokens ?? '?'} tokens, ${c.costUsd === undefined ? 'cost unavailable' : `$${c.costUsd.toFixed(4)}`}${c.ms ? `, ${(c.ms / 1000).toFixed(1)}s` : ''}`).join('\n')
  }
}

// Your answers on the card. Assumptions are ticked (true) or crossed (false), by index.
export interface EngineerAnswers {
  original?: string // only an associated sent-message edit may revise the original wording
  answers: Record<string, { option?: string; text?: string }> // by question id
  assumptions: Record<number, boolean>
  assumptionEdits?: Record<number, string> // an assumption's wording as you edited it, by index (else the generated one)
  choices?: Record<number, string> // "Ask before you start": the default as you changed it, by index
  brief?: string // the brief as you edited it (else the generated one)
  effort?: Effort // no longer set by the card (kept so older drafts still read)
  // The card's worker dropdown: a worker's name (your choice, binding on the
  // orchestrator), WORKER_AUTO (let the orchestrator decide), or unset (the suggestion).
  worker?: string
  // The card's Account dropdown (more than one usage account): an account id you picked, or
  // unset (the recommended account: the pin, else automatic). Only a pick other than the
  // recommended one adds the "Usage account: …" line (src/shared/workerAccount.ts briefAccountLine).
  account?: string
  // The card's worker dropdown while an OpenAI account is picked: one of the models that account's
  // Codex offers (src/shared/projectAccounts.ts workerModelChoices). Unset: the account's default (Astra).
  codexModel?: string
  codexEffort?: string
  extra?: string // "Additional info": anything else you told it (kept from round to round)
  files?: FileChip[] // files dropped on the Additional info box (pictures go as pictures, the rest by path)
  // Pictures pasted, dropped or picked on the card: sent with Confirm & start (not kept between rounds on disk).
  images?: ImageAttachment[]
  // The card's "Research first" toggle (src/shared/research.ts): unset follows researchDefault.
  research?: boolean
  // The card's per-task QQloop opt-in: unset is off unless the task is a significant visual result (QQ-09).
  qqloop?: boolean
  // QQloop's checks for this task (QQ-13): unset or '' is agreed with the helper; 'code', 'visual' or 'both' is the owner's own choice.
  qqMode?: import('./qqMode').QQMode | ''
  // Retired with the 2 Nov split's Visual review tick (QQ-13): an old card's answer still reads as the owner's choice (qqPicksOf).
  // Who reviews each check on this task: unset, the choice in Settings, else Automatic; 'auto': Automatic for this task (src/shared/qqReviewKinds.ts).
  visualReview?: boolean
  visualReviewer?: import('./qqReviewKinds').QQReviewerPick | 'auto'
  codeReviewer?: import('./qqReviewKinds').QQReviewerPick | 'auto'
  // The card's "Concept review" toggle (src/shared/conceptReview.ts): off unless ticked.
  conceptReview?: boolean
  // The card's "5 Whys" toggle (src/shared/fiveWhys.ts fiveWhysOf): unset follows the engineer's problem flag;
  // true forces the 5 Whys, false skips it.
  fiveWhys?: boolean
  // The card's "Detailed object building (TMS)" tick (src/shared/tmsSkill.ts tmsSkillOf): unset follows the engineer's
  // call; true or false is the owner's own tick or untick, which always wins and is what the job carries.
  tms?: boolean
  // The card's "EGM — Evani Game Builder" tick (src/shared/egm.ts egmOf): off unless the customer ticks it (never the engineer's call).
  egm?: boolean
}

// The card's "Additional info" box, cleaned up ('' when empty).
export function extraText(answers: Pick<EngineerAnswers, 'extra' | 'files'> | undefined): string {
  const text = (answers?.extra ?? '').replace(/\r\n/g, '\n').trim()
  return [text, chipsText(answers?.files)].filter(Boolean).join('\n\n')
}

export type EngineerSource = 'composer' | 'voice' | 'phone' | 'other'

// A "Prompt engineer" card in a project's chat.
//   thinking  the engineer call is running
//   ready     waiting for you to confirm, ask again or cancel
//   error     every try failed (promptEngineerGate.ts): Try again; nothing was sent
export interface EngineerCard {
  editOf?: { token: string; submissionId: string; revision: number }
  editAnswers?: EngineerAnswers // complete accepted answers when reopening this exact task (or a saved plan)
  fromStep?: string // reopened from this Next steps entry (a saved plan, src/shared/savedPlan.ts)
  id: string
  projectId: string
  original: string // your own words
  images: number // attached images (kept in the main process)
  source: EngineerSource
  mode: SendMode
  // The owner picked "CEO" in the message box for this message: once confirmed, its job alone runs in CEO mode (OWN-13).
  jobCeo?: true
  state: 'thinking' | 'ready' | 'error'
  error?: string
  attempt?: number // while thinking: which try this is (2 or 3 after a failed one; promptEngineerGate.ts)
  round: number // engineer calls so far
  maxRounds: number
  result?: EngineerResult
  previous?: EngineerAnswers // the answers the last "Ask again" used
  costs: EngineerCost[]
  model?: string // the model and effort of the latest (or running) call, from Settings when it started
  effort?: string
  estimate?: number // usage estimate for the work, % of the 5-hour session limit (the suggested worker)
  estimateNote?: string
  estimates?: Record<string, { estimate?: number; note: string }> // the same for each worker, by name (the dropdown)
  // Only on a card sent to a phone (promptEngineer.ts phoneHelperView): what its Helper settings may offer (src/shared/phoneHelper.ts).
  phoneHelper?: import('./phoneHelper').PhoneHelperView
  createdAt: number
}

// A finished brief saved for later as a Next steps entry ("Add to next steps" on the card; src/shared/savedPlan.ts).
// Everything needed to reopen the same card: nothing here starts a worker.
export interface SavedPlan {
  original: string // your own words
  result: EngineerResult // the engineer's brief, assumptions, questions and choices
  answers: EngineerAnswers // your answers and edits on the card (pictures are kept beside the step)
  round: number // engineer calls so far
  savedAt: number
}

// Card state kept in the main process (images aren't sent to the window).
export interface StoredCard extends EngineerCard {
  imageData: ImageAttachment[]
  // Reply on a synced job's answer (SyncJobCard.tsx): that job's id, so the confirmed prompt goes back to the PC that
  // did the work (syncEngineCore.ts prompt `replyTo`). Left out on every other card.
  replyTo?: string
}

// ---- Is this a request for work? ----
// A cheap first guess with no Claude call. 'unsure' goes to the engineer call,
// which also says whether it's work (and when unsure, it's treated as work).

export type MessageKind = 'work' | 'question' | 'chat' | 'command' | 'unsure'

const WORK_VERBS = [
  'add', 'build', 'make', 'create', 'implement', 'fix', 'change', 'update', 'remove', 'delete', 'refactor', 'rename', 'move',
  'write', 'improve', 'optimise', 'optimize', 'install', 'deploy', 'migrate', 'replace', 'convert', 'support', 'wire',
  'integrate', 'redesign', 'clean', 'speed', 'prevent', 'handle', 'debug', 'tweak', 'adjust', 'swap', 'port', 'upgrade',
  'enable', 'disable', 'allow', 'polish', 'rework', 'rewrite', 'restyle', 'animate', 'hook', 'set', 'setup', 'put', 'turn',
  'hide', 'show', 'increase', 'decrease', 'reduce', 'raise', 'lower', 'split', 'merge', 'extract', 'generate', 'test',
  'document', 'translate', 'design', 'stop', 'start', 'run', 'commit', 'release', 'publish', 'ship', 'bump', 'resize',
  'repair', 'reset', 'sort', 'filter', 'cache', 'limit', 'center', 'centre', 'align', 'smooth', 'slow', 'shrink', 'expand', 'get'
]
const WORK_VERB = new RegExp(`\\b(${WORK_VERBS.join('|')})(s|es|ed|ing)?\\b`, 'i')
// "I want…", "it should…", "we need…": wishes are requests too.
const WISH = /\b(i (want|need|would like|'d like|wanna)|we (want|need|should)|should|shouldn'?t|needs to|has to|must|there should be|lets|let's|let me|please|pls|plz|can we|could we|gotta|have to)\b/i
const POLITE_ASK = new RegExp(`^(can|could|would|will) (you|we|u)\\b.*\\b(${WORK_VERBS.join('|')})(s|ed|ing)?\\b`, 'i')
// Questions that ask for an explanation or an opinion rather than a change.
const QUESTION_START =
  /^(what|whats|what's|why|how|where|when|which|who|whose|is|are|was|were|does|do|did|has|have|had|should i|explain|tell me|describe|summari[sz]e|remind me|any idea|do you know|is there|are there)\b/i
// "how do I add…", "what's the best way to…": asking how, not asking for it.
const HOW_TO = /^(how (do|can|should|would) (i|we|you)|what('?s| is) the (best|right|easiest) way)\b/i
const CHIT_CHAT =
  /^(thanks|thank you|thx|ty|cheers|ok|okay|k|kk|great|nice|cool|lol|haha|hi|hello|hey|yo|morning|good (morning|night|evening)|yes|yeah|yep|yup|no|nope|nah|sure|fine|good|good job|well done|perfect|awesome|brilliant|amazing|love it|sounds good|got it|np|no worries|wow|ah|oh|hmm+|ta)\b[\s!.,:)(-]*$/i

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length

export function classifyMessage(raw: string): MessageKind {
  const text = raw.trim()
  if (!text) return 'chat'
  if (/^\/[a-z]/i.test(text)) return 'command' // /compact, /clear…
  if (text.startsWith('⏰ Scheduled: ')) return 'command' // scheduled runs skip the engineer
  const flat = text.replace(/\s+/g, ' ')
  if (CHIT_CHAT.test(flat)) return 'chat'
  if (POLITE_ASK.test(flat)) return 'work'
  if (HOW_TO.test(flat)) return 'question'
  // "When you're done, add X": a condition, then an instruction.
  if (new RegExp(`^(when|once|after|before|if)\\b[^?]*,\\s*(then |please |also )?(${WORK_VERBS.join('|')})\\b`, 'i').test(flat)) return 'work'
  if (QUESTION_START.test(flat)) {
    // "Is it possible to add X? If so, do it": a question that asks for work.
    if (/\b(if so|then (do|go ahead)|go ahead|do it|and (then )?(add|fix|make|build|implement|change))\b/i.test(flat)) return 'work'
    // No question mark and a word like "add" or "fix": let the engineer call decide.
    if (!/\?/.test(flat) && (WORK_VERB.test(flat.replace(/^\S+\s+\S+/, '')) || WISH.test(flat)) && words(flat) > 6) return 'unsure'
    return 'question'
  }
  if (WISH.test(flat) || WORK_VERB.test(flat)) return 'work'
  // "that works now, nice": feedback, not a request.
  if (words(flat) <= 8 && /\b(works?|worked|working|good|great|nice|perfect|fixed|done|better|thanks|love|lovely|spot on)\b/i.test(flat)) return 'chat'
  if (/\?\s*$/.test(flat) && words(flat) <= 25) return 'question'
  if (words(flat) <= 3) return 'chat'
  return 'unsure'
}

// Whether a message should go through the engineer when it's on.
export function wantsEngineer(text: string): boolean {
  const kind = classifyMessage(text)
  return kind === 'work' || kind === 'unsure'
}

// A steer (sent while Claude is working) goes through the engineer like any
// message; only a short correction to the current task ("no, make it blue") skips it.
const STEER_START =
  /^(no|nope|nah|wait|stop|hold on|hang on|actually|instead|rather|not|don'?t|do not|never ?mind|nvm|hmm|oh|oops|also make sure|make sure|remember|careful|use|try|keep|skip|ignore|forget|leave|that'?s|thats|it'?s|its|you)\b/i
const NEW_TASK =
  /\b(new task|separate(ly)?|another (thing|task|feature)|unrelated|(also|and) (can you |could you |please )?(add|build|make(?! sure)|create|implement)|next,? (add|build|make|create|implement|i want)|after (that|this)|when you('?re| are) (done|finished)|once (you('?re| are)|that'?s|this is) (done|finished)|while you'?re at it|later,? )\b/i

export function looksLikeNewTask(raw: string): boolean {
  const text = raw.trim().replace(/\s+/g, ' ')
  if (classifyMessage(text) !== 'work' && classifyMessage(text) !== 'unsure') return false
  if (NEW_TASK.test(text)) return true
  const correction = STEER_START.test(text) || /\b(instead|rather than|that'?s wrong|not what i)\b/i.test(text)
  return !correction || words(text) >= 25
}

// The old word-based decision. It no longer routes your messages: with the prompt engineer on, every
// message you type gets a card (src/shared/promptEngineerGate.ts engineerGate). Kept for its tests.
export function shouldEngineer(text: string, opts: { busy: boolean; mode: SendMode; scheduled?: boolean }): boolean {
  if (opts.scheduled || !wantsEngineer(text)) return false
  // Forwarded from another project with "Send to …" (handoff.ts): you already chose to send it
  // as it was, there or here, so it isn't intercepted again (even from the message box).
  if (parseForwarded(text)) return false
  // A steer while Claude works (a queued message is a new turn, so it counts as a normal one).
  if (opts.busy && opts.mode === 'steer') return looksLikeNewTask(text)
  return true
}

// After the first call: the engineer says it isn't work and the local guess
// wasn't sure either (or thought it a question). No longer used to send anything
// as it was: a card you asked for always stays (src/shared/promptEngineerGate.ts).
export function sendAsIs(intent: EngineerResult['intent'], original: string, opts: { round: number; forced: boolean }): boolean {
  return opts.round === 0 && !opts.forced && intent !== 'work' && classifyMessage(original) !== 'work'
}

// ---- The brief as text (the card's editable box) ----

const bullets = (items: string[]) => items.map((x) => `- ${x}`).join('\n')

export function briefToText(b: EngineerBrief): string {
  const parts = [`Goal: ${b.goal}`]
  if (b.inScope.length) parts.push(`In scope:\n${bullets(b.inScope)}`)
  if (b.outOfScope.length) parts.push(`Out of scope:\n${bullets(b.outOfScope)}`)
  if (b.areas.length) parts.push(`Likely affected areas:\n${bullets(b.areas)}`)
  if (b.acceptance.length) parts.push(`Acceptance criteria:\n${bullets(b.acceptance)}`)
  if (b.constraints.length) parts.push(`Constraints:\n${bullets(b.constraints)}`)
  return parts.join('\n\n')
}

// ---- The message the orchestrator gets ----

export const ENGINEERED_HEAD = '[Vibe prompt engineer: confirmed brief]'

// How the orchestrator should turn the brief into agent briefs (after Anthropic's
// "Prompting Claude Opus 5.5" guide: state the completion condition up front,
// name specific things to avoid, look around before changing anything, and name
// the stops you want). It sits on the head line, so the chat folds it away.
export const ENGINEERED_GUIDANCE =
  'In each agent brief, state the goal and the completion condition up front (the acceptance criteria that apply, as checks the agent can run when it finishes). ' +
  'Pass on the constraints as concrete things to keep or avoid, not general wishes. ' +
  'Have the agent read the likely affected areas and the code around them, including parts the brief does not name, before changing anything. ' +
  'Say when it should stop and report: when the completion condition is met, or when nothing more can move without a decision from the user ' +
  '(it carries on with whatever does not depend on that decision, and still confirms risky or destructive actions).'

// "Done means checked" (src/shared/doneCheck.ts): the ready card shows these ticks in plain words.
export const ACCEPTANCE_TICKS_GUIDANCE =
  'Ask each agent to end its report with an "Acceptance:" block: one line per acceptance criterion that applied to it, in the brief\'s order, ' +
  'each exactly "✓ <criterion in plain words> — <evidence>" or "✗ <criterion in plain words> — <why not>", ' +
  'or "○ <criterion in plain words> — <why it is outside its job>" only for something that isn\'t its own work (for example tests failing in files another worker is changing): ' +
  'a ○ line is a note and never counts against it, and anything about its own work stays ✓ or ✗. ' +
  'Every line needs both parts, the criterion in words a non-technical user understands, so the user sees what was checked; ' +
  'Evani.App sends a report back once to restate a block that is missing, short or incomplete.'

// ---- Which worker does the work (the card's dropdown) ----

export const WORKER_AUTO = 'auto' // "Let the orchestrator decide"

// The worker the engineer suggests, within the roster the project allows.
export function suggestedWorker(result: Pick<EngineerResult, 'effort' | 'suggestedModel'>, roster: Worker[] = WORKERS): Worker {
  return workerFor(result.suggestedModel ?? 'opus', result.effort, roster)
}

export interface WorkerChoice {
  name: string
  by: 'user' | 'suggested'
}

// What the brief tells the orchestrator: your pick (binding), the suggestion
// (it may adjust), or nothing ("Let the orchestrator decide").
export function workerChoice(answers: Pick<EngineerAnswers, 'worker'>, result: Pick<EngineerResult, 'effort' | 'suggestedModel'>, roster: Worker[] = WORKERS): WorkerChoice | undefined {
  if (answers.worker === WORKER_AUTO) return undefined
  const picked = workerByName(answers.worker)
  if (picked && roster.some((w) => w.name === picked.name)) return { name: picked.name, by: 'user' }
  return { name: suggestedWorker(result, roster).name, by: 'suggested' }
}

// Re-evaluate saved cards against the selected account, without changing that account.
// Explicit choices retain their intent; the launch/confirmation guard reports exhaustion.
// `account`: the reading every model is judged on, or one per model (accountPolicy.ts modelReadingIn: the
// bundle account that would run that model, so one account's used-up Fable week doesn't hide another's room).
export function usageWorkerChoice(answers: Pick<EngineerAnswers, 'worker'>, result: Pick<EngineerResult, 'effort' | 'suggestedModel'>, roster: Worker[], account?: AccountReading | ((model: string) => AccountReading)): { suggested?: Worker; choice?: WorkerChoice } {
  const readingFor = (model: string): AccountReading => (typeof account === 'function' ? account(model) : account!)
  const available = account ? roster.filter((w) => modelAllowed(workerRunOf(w).model, false) && usable(readingFor(workerRunOf(w).model), workerRunOf(w).model)) : []
  const suggested = available.length ? suggestedWorker(result, available) : undefined
  const explicit = answers.worker && answers.worker !== WORKER_AUTO ? roster.find((w) => w.name === answers.worker) : undefined
  const choice: WorkerChoice | undefined = explicit ? { name: explicit.name, by: 'user' } : answers.worker === WORKER_AUTO || !suggested ? undefined : { name: suggested.name, by: 'suggested' }
  return { suggested, choice }
}

export function workerLine(choice: WorkerChoice): string {
  if (choice.by !== 'user') return `Suggested worker: ${choice.name} (orchestrator may adjust).`
  // His pick binds (OWN-10): the model it runs on, and that a start on another model is turned back (shared/chosenWorker.ts).
  const w = workerByName(choice.name)
  const label = w ? workerRunOf(w).label : ''
  return `Worker: ${choice.name} (chosen by the user). Use this worker for the work.` +
    (label ? ` It runs on ${label}: start every worker for this task as "${choice.name}" (Evani.App turns back a start on another model), say ${label} when you tell the user who is doing it, and if ${label} can't run now, tell the user plainly; never use another model instead.` : '')
}

// The assumptions as the user left them: their edited wording where they changed one (an emptied box keeps the original).
export function assumptionsWithEdits(assumptions: string[], answers: Pick<EngineerAnswers, 'assumptionEdits'> | undefined): string[] {
  return assumptions.map((a, i) => answers?.assumptionEdits?.[i]?.trim() || a)
}

export interface ComposeInput {
  original: string
  brief: string
  title?: string
  questions: EngineerQuestion[]
  assumptions: string[]
  answers: EngineerAnswers
  worker?: WorkerChoice
  research?: boolean // "Research first": the toggle's value (researchFirstOf); unset adds no line
  researchWhy?: string // the engineer's reason for it, when it is "yes" and the user left it standing
  ticks?: boolean // "Done means checked" is on: reports end with the acceptance criteria, ticked
  choices?: EngineerChoice[] // "Ask before you start" is on: the choices the work will face (your defaults in answers.choices)
  qqloop?: boolean // "QQloop": the toggle's value (qqLoopOf); off adds nothing at all
  qqChecks?: { mode?: import('./qqMode').QQMode; maker?: string } // QQloop's checks (QQ-13): its line, with QQloop on. Off adds nothing at all
  conceptReview?: boolean // "Concept review": the toggle's value (conceptReviewOf); off adds nothing at all
  rootCause?: boolean // a problem request (EngineerResult.rootCauseAnalysis): the 5 Whys line; off adds nothing
  egm?: boolean // "EGM — Evani Game Builder" is ticked (egmOf): its line; off adds nothing at all
  emesh?: string // E.Mesh's line (src/shared/emesh.ts emeshLineOf): none adds nothing
  tms?: TmsTarget // "Detailed object building (TMS)" is ticked (tmsSkillOf): its line, with the route from the user's own words; off adds nothing
  accountLine?: string | null // "Usage account: … (id …, chosen by the user)" (briefAccountLine); none adds nothing
  // An OpenAI account is chosen: the Codex model its workers run on. Replaces the Claude worker line.
  codexModel?: string | null
  codexEffort?: string
}

// The brief's line when the card's account is an OpenAI one: workers run as Codex agents on the model the user chose.
export function codexModelLine(model: string, effort?: string): string {
  return `Worker model: ${model} (Codex model, chosen by the user). The workers run on OpenAI as Codex agents: pass model "${model}"${effort ? ` and effort "${effort}"` : ''} when you start each of them.`
}

// Your answer to one question, in words ('' if you didn't answer).
export function answerText(answer: { option?: string; text?: string } | undefined): string {
  const option = answer?.option?.trim() ?? ''
  const text = answer?.text?.trim() ?? ''
  if (option && text) return `${option} (${text})`
  return option || text
}

export function composeEngineered(input: ComposeInput): string {
  const { original, questions, answers } = input
  const assumptions = assumptionsWithEdits(input.assumptions, answers)
  const answered = questions.map((q) => ({ q, a: answerText(answers.answers[q.id]) })).filter((x) => x.a)
  const unanswered = questions.filter((q) => !answerText(answers.answers[q.id]))
  const confirmed = assumptions.filter((_, i) => answers.assumptions[i] === true)
  const rejected = assumptions.filter((_, i) => answers.assumptions[i] === false)
  const unchecked = assumptions.filter((_, i) => answers.assumptions[i] === undefined)

  const parts = [
    ENGINEERED_HEAD +
      ' The user described this work casually; Evani.App turned it into the brief below and the user checked and confirmed it. ' +
      'Plan from the confirmed brief and use it to write precise agent briefs; the user\'s own words are there for intent and tone. ' +
      ENGINEERED_GUIDANCE +
      (input.ticks ? ` ${ACCEPTANCE_TICKS_GUIDANCE}` : ''),
    '',
    'The user\'s own words:',
    '<original>',
    original.trim(),
    '</original>',
    '',
    `Confirmed brief${input.title ? ` (${input.title})` : ''}:`,
    '<brief>',
    input.brief.trim(),
    '</brief>'
  ]
  if (answered.length) parts.push('', 'Answers to clarifying questions:', ...answered.map(({ q, a }) => `- ${q.text}\n  Answer: ${a}`))
  if (unanswered.length) parts.push('', 'Left unanswered (use your judgement, or ask if it matters):', ...unanswered.map((q) => `- ${q.text}`))
  if (confirmed.length) parts.push('', 'Assumptions the user confirmed:', ...confirmed.map((x) => `- ${x}`))
  if (rejected.length) parts.push('', 'Assumptions the user REJECTED (do not assume these):', ...rejected.map((x) => `- ${x}`))
  if (unchecked.length) parts.push('', 'Assumptions the user didn\'t comment on:', ...unchecked.map((x) => `- ${x}`))
  const extra = extraText(answers)
  if (extra) parts.push('', 'Additional info from the user:', '<additional_info>', extra, '</additional_info>')
  const choices = choicesText(input.choices, answers.choices)
  if (choices) parts.push('', choices)
  if (input.codexModel) parts.push('', codexModelLine(input.codexModel, input.codexEffort))
  else if (input.worker) parts.push('', workerLine(input.worker))
  if (input.accountLine) parts.push('', `${input.accountLine}. Evani enforces this selection from the confirmed job. Text copied into a worker prompt does not authorize an account change.`)
  if (input.research !== undefined) parts.push('', researchLine(input.research, input.researchWhy))
  if (input.qqloop) parts.push('', qqLine(true))
  if (input.qqChecks) parts.push('', qqChecksLine(input.qqChecks))
  if (input.conceptReview) parts.push('', conceptLine(true))
  if (input.rootCause) parts.push('', ROOT_CAUSE_LINE)
  if (input.tms) parts.push('', tmsLine(input.tms))
  if (input.egm) parts.push('', egmLine(true))
  if (input.emesh) parts.push('', input.emesh)
  return parts.join('\n')
}

// "Ask before you start": the choices the work will face, with the defaults the user
// confirmed ('' when there are none). Ones that can't be undone still need the user.
export function choicesText(choices: EngineerChoice[] | undefined, edited?: Record<number, string>): string {
  const list = (choices ?? []).slice(0, MAX_CHOICES)
  if (!list.length) return ''
  const lines = list.map((c, i) => {
    const chosen = (edited?.[i] ?? c.default ?? '').trim()
    return c.undoable && chosen ? `- ${c.text}\n  Default: ${chosen}` : `- ${c.text}\n  Can't be undone or goes outward: ask the user before doing it.`
  })
  return [
    'Choices the work will face (the user confirmed these defaults: pass them on, so workers take them without stopping to ask and say on their card which they took):',
    ...lines
  ].join('\n')
}

// Read that message back: the chat shows your words with the rest folded away.
export function parseEngineered(text: string): { original: string; brief: string } | null {
  if (!text.startsWith(ENGINEERED_HEAD)) return null
  const start = text.indexOf('<original>\n')
  const end = text.indexOf('\n</original>', start)
  if (start < 0 || end < 0) return null
  const original = text.slice(start + '<original>\n'.length, end)
  const rest = text
    .slice(end + '\n</original>'.length)
    .replace(/^\s+/, '')
    .replace(/<brief>\n|\n<\/brief>/g, '')
    .trim()
  return { original, brief: rest }
}

// ---- Glossary: casual phrases -> terms, learnt from confirmed briefs ----

export const MAX_GLOSSARY = 80

const normPhrase = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()

// Add the translations a confirmed brief used. An existing phrase takes the new
// term (your edits in Settings are kept unless the new brief disagrees).
export function mergeGlossary(current: GlossaryEntry[], learnt: GlossaryEntry[], now = Date.now()): GlossaryEntry[] {
  const out = current.map((e) => ({ ...e }))
  for (const entry of learnt) {
    const casual = entry.casual.trim()
    const term = entry.term.trim()
    if (!casual || !term || casual.length > 40 || casual.split(/\s+/).length > 5 || term.length > 120 || normPhrase(casual) === normPhrase(term)) continue
    const existing = out.find((e) => normPhrase(e.casual) === normPhrase(casual))
    if (existing) {
      existing.term = term
      existing.uses = (existing.uses ?? 0) + 1
      existing.updatedAt = now
    } else out.push({ casual, term, uses: 1, updatedAt: now })
  }
  // Keep the most used (then most recent) when there are too many.
  if (out.length > MAX_GLOSSARY) {
    out.sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    out.length = MAX_GLOSSARY
  }
  return out
}

// Whether your answers since the last call change enough to be worth asking again.
export function answersChanged(answers: EngineerAnswers, previous: EngineerAnswers | undefined, originalBrief: string): boolean {
  const said = (a: EngineerAnswers | undefined) =>
    JSON.stringify({
      answers: Object.fromEntries(Object.entries(a?.answers ?? {}).map(([k, v]) => [k, answerText(v)]).filter(([, v]) => v)),
      rejected: Object.entries(a?.assumptions ?? {}).filter(([, v]) => v === false).map(([k]) => k).sort(),
      worded: Object.entries(a?.assumptionEdits ?? {}).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]).sort()
    })
  const editedBrief = !!answers.brief && answers.brief.trim() !== originalBrief.trim()
  return said(answers) !== said(previous) || editedBrief || extraText(answers) !== extraText(previous)
}

// ---- Which model and effort the engineer call runs on (Settings > General) ----

export type EngineerEffort = 'low' | 'medium' | 'high'
export const ENGINEER_EFFORTS: EngineerEffort[] = ['low', 'medium', 'high']

// Historical default, retained for older lists. Unset settings now inherit the orchestrator.
export const DEFAULT_ENGINEER_MODEL = 'claude-sonnet-5-5'
export const DEFAULT_ENGINEER_EFFORT: EngineerEffort = 'low'

export interface EngineerModel {
  id: string // passed to `claude -p --model`
  name: string // "Sonnet 5.5"
  effort?: boolean // whether it takes an effort level (false: the effort is ignored)
}

// Used until Claude Code has reported its own list (src/main/promptEngineerModels.ts).
export const BUILTIN_ENGINEER_MODELS: EngineerModel[] = [
  { id: 'claude-fable-5-1', name: 'Fable 5.1', effort: true },
  { id: 'claude-opus-5-5', name: 'Opus 5.5', effort: true },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', effort: true },
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', effort: false }
]

// The models list as Claude Code saved it (userData/prompt-engineer-models.json).
export interface EngineerModelList {
  models: EngineerModel[]
  source: 'claude' | 'builtin' // reported by Claude Code, or the list above
  at?: number // when Claude Code reported it
}

// Claude Code's supportedModels() rows -> our list: the full model id (an
// alias row like "sonnet" gives its resolvedModel), no "Default" row, no repeats.
export function normalizeModels(reported: unknown): EngineerModel[] {
  if (!Array.isArray(reported)) return []
  const out: EngineerModel[] = []
  for (const row of reported) {
    if (!row || typeof row !== 'object') continue
    const r = row as { value?: unknown; resolvedModel?: unknown; displayName?: unknown; supportsEffort?: unknown }
    const value = typeof r.value === 'string' ? r.value.trim() : ''
    const id = (typeof r.resolvedModel === 'string' && r.resolvedModel.trim()) || value
    if (!id || value === 'default' || !/^[a-z0-9][a-z0-9._\-[\]]*$/i.test(id) || out.some((m) => m.id === id)) continue
    const name = typeof r.displayName === 'string' && r.displayName.trim() && !/^default\b/i.test(r.displayName) ? r.displayName.trim() : modelName(id)
    out.push({ id, name, effort: r.supportsEffort === true })
  }
  return out
}

// The options for the picker: the saved list, else the built-in one, with the
// current choice kept in it even when the list no longer has it.
export function engineerModelOptions(saved: EngineerModelList | null | undefined, current?: string): EngineerModel[] {
  const list = saved?.models?.length ? [...saved.models] : [...BUILTIN_ENGINEER_MODELS]
  if (current && !list.some((m) => m.id === current)) {
    list.push(BUILTIN_ENGINEER_MODELS.find((m) => m.id === current) ?? { id: current, name: modelName(current) })
  }
  return list
}

// "claude-sonnet-5-5" -> "Sonnet 5.5", "claude-haiku-4-5-20251001" -> "Haiku 4.5",
// "sonnet" -> "Sonnet". Several (comma separated) -> "Sonnet 5.5 + Haiku 4.5".
export function modelName(model: string): string {
  const names = model
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
    .map((m) => {
      const known = BUILTIN_ENGINEER_MODELS.find((x) => x.id === m)
      if (known) return known.name
      const x = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(m)
      if (x) return `${x[1].charAt(0).toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? `.${x[3]}` : ''}`
      return m.charAt(0).toUpperCase() + m.slice(1)
    })
  return [...new Set(names)].join(' + ')
}

// The card's label: "Sonnet 5.5 · low" (no effort for a model that ignores it, or when unknown).
// Of several models ("claude-sonnet-5-5, claude-haiku-…": Claude Code's own small
// Haiku side call shows up too) only the main one: the first that isn't Haiku.
export function runLabel(model: string | undefined, effort: string | undefined): string {
  const all = (model ?? '').split(',').map((m) => m.trim()).filter(Boolean)
  const main = all.find((m) => !/haiku/i.test(m)) ?? all[0]
  if (!main) return ''
  const name = modelName(main)
  return effort && !/^haiku( [1-4]\b|$)/i.test(name) ? `${name} · ${effort}` : name
}

// What Confirm & start saves on the task for its QQ reviews (src/main/qqConsent.ts issueQQTask).
export interface QQTaskPicks {
  code?: false
  codeReviewer?: import('./qqReviewKinds').QQReviewerPick
  visual?: { reviewer: import('./qqReviewKinds').QQReviewerPick }
  negotiate?: true // QQloop agrees its checks with the helper (QQ-13)
  mode?: import('./qqMode').QQMode // the owner's own choice of checks on the card
  visualTopic?: true
}
