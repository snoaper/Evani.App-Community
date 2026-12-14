// The phone's "Helper settings" on a Prompt engineer card (Evani Remote, docs/remote.md): the worker model and effort
// and the card's switches, as the PC's card shows them, so a brief approved from the phone starts its helpers with the
// owner's own choices.
//
//   The PC works out what the phone may offer (promptEngineer.ts phoneHelperView: the roster under the project's Worker
//   models and Settings > Models, each worker's room, the suggestion, the QQloop default, whether TMS is offered) and
//   sends it on the card as `phoneHelper`. The phone only draws it: it never has a list of models of its own.
//   The switches use the card's own shared rules (fiveWhysOf, tmsSkillOf, researchFirstOf, ...), so a brief reads the
//   same on both. A phone sends back only what the owner changed (phoneHelperAnswers), and the PC checks it again
//   (phoneWorkerOk) before it counts: an account, an OpenAI model or a paid key is never the phone's to pick.
//
//   cleanPhoneHelper(v)            the view as a phone may receive it (bounded, plain words)
//   helperWorkerPick(view, a)      the worker the card shows: the owner's pick, else the suggestion, else "let it decide"
//   helperWorkerLabel(view, a)     that pick in words, for the closed header
//   helperSwitches(card, a, view)  the card's switches with their values, in the card's own order
//   helperAnswersPatch(...)        a change to the answers (one switch or the worker)
//   phoneWorkerOk(name, roster)    the PC's check of a worker a phone named

import { WORKER_AUTO, type EngineerAnswers, type EngineerCard } from './promptEngineer'
import { FIVE_WHYS_LABEL, FIVE_WHYS_TOOLTIP, fiveWhysOf } from './fiveWhys'
import { TMS_LABEL, TMS_TOOLTIP, tmsSkillOf } from './tmsSkill'
import { EGM_LABEL, EGM_TOOLTIP, egmOf } from './egm'
import { CONCEPT_LABEL, CONCEPT_TOOLTIP, conceptReviewOf } from './conceptReview'
import { researchDefault, researchFirstOf } from './research'
import { qqModeOf, type QQMode } from './qqMode'
import { QQ_LABEL } from './bible/names'
import { qqSuggested, qqTooltip } from './qqLoop'
import type { Worker } from './workers'

export interface PhoneHelperWorker {
  name: string // the worker type's name: what the card sends back
  label: string // "Opus 5.5 · High", as workerLabel words it
  ok: boolean // the account has room for it (the PC's card greys it otherwise)
  note?: string // why not, in the card's own words
}

export interface PhoneHelperView {
  workers: PhoneHelperWorker[] // the card's picker, in its order
  suggested?: string // the worker the card shows until you pick one
  qqloop: boolean // QQloop's tick as the PC's card would show it for this brief
  visualOffered: boolean // the PC's card offers QQloop's "checks" (visual review is possible here)
  tmsAvailable: boolean // the project's Evani.dev tab is shown, so TMS and EGM are offered
}

export const HELPER_SETTINGS_TITLE = 'Helper settings'
export const WORKER_AUTO_LABEL = 'Let the orchestrator decide'
const MAX_WORKERS = 40

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined)

// The view as a phone may receive it. Anything odd is dropped; none at all (an older PC) is undefined.
export function cleanPhoneHelper(v: unknown): PhoneHelperView | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  const workers: PhoneHelperWorker[] = []
  for (const w of Array.isArray(o.workers) ? o.workers.slice(0, MAX_WORKERS) : []) {
    const x = (w && typeof w === 'object' ? w : {}) as Record<string, unknown>
    const name = text(x.name, 60)
    const label = text(x.label, 120)
    if (!name || !label) continue
    const note = text(x.note, 200)
    workers.push({ name, label, ok: x.ok !== false, ...(note ? { note } : {}) })
  }
  const suggested = text(o.suggested, 60)
  return {
    workers,
    ...(suggested && workers.some((w) => w.name === suggested) ? { suggested } : {}),
    qqloop: o.qqloop === true,
    visualOffered: o.visualOffered === true,
    tmsAvailable: o.tmsAvailable !== false
  }
}

// The worker the card shows: the owner's pick (it must be one the card lists), else the suggestion, else "let it decide".
export function helperWorkerPick(view: PhoneHelperView, answers: Pick<EngineerAnswers, 'worker'>): string {
  if (answers.worker === WORKER_AUTO) return WORKER_AUTO
  if (answers.worker && view.workers.some((w) => w.name === answers.worker)) return answers.worker
  return view.suggested ?? WORKER_AUTO
}

export function helperWorkerLabel(view: PhoneHelperView, answers: Pick<EngineerAnswers, 'worker'>): string {
  const picked = helperWorkerPick(view, answers)
  return view.workers.find((w) => w.name === picked)?.label ?? WORKER_AUTO_LABEL
}

export type HelperSwitchKey = 'research' | 'qqloop' | 'conceptReview' | 'fiveWhys' | 'tms' | 'egm'

export interface HelperSwitch {
  key: HelperSwitchKey
  label: string
  title: string
  on: boolean
  suggested: boolean // the engineer's own call (the card's blue "suggested" look)
}

type SwitchCard = Pick<EngineerCard, 'original' | 'result'>

// The card's switches (PromptEngineerCard.tsx "How it runs"), the same ones in the same order, each with the value the
// PC's card would show for this brief and these answers. QQloop's default comes from the PC (it needs the accounts).
export function helperSwitches(card: SwitchCard, answers: EngineerAnswers, view: PhoneHelperView): HelperSwitch[] {
  const result = card.result
  if (!result) return []
  const work = !result.intent || result.intent === 'work'
  const researchInput = { original: card.original, title: result.brief.title, goal: result.brief.goal, size: result.size, intent: result.intent, decision: result.research }
  const out: HelperSwitch[] = [
    {
      key: 'research',
      label: 'Research first',
      title: 'Before building, a research worker looks for what others have already made and shows a Prior art card.',
      on: researchFirstOf(answers, researchInput),
      suggested: researchDefault(researchInput)
    }
  ]
  if (work) {
    const qqSuggestedHere = qqSuggested({ original: card.original, title: result.brief.title, goal: result.brief.goal, intent: result.intent })
    out.push({ key: 'qqloop', label: QQ_LABEL, title: qqTooltip(qqSuggestedHere), on: typeof answers.qqloop === 'boolean' ? answers.qqloop : view.qqloop, suggested: qqSuggestedHere })
    out.push({ key: 'conceptReview', label: CONCEPT_LABEL, title: CONCEPT_TOOLTIP, on: conceptReviewOf(answers, result.intent), suggested: false })
    out.push({ key: 'fiveWhys', label: FIVE_WHYS_LABEL, title: FIVE_WHYS_TOOLTIP, on: fiveWhysOf(answers, result), suggested: result.rootCauseAnalysis === true })
    if (view.tmsAvailable) {
      out.push({ key: 'tms', label: TMS_LABEL, title: TMS_TOOLTIP, on: tmsSkillOf(answers, result), suggested: !!result.tmsSkill })
      out.push({ key: 'egm', label: EGM_LABEL, title: EGM_TOOLTIP, on: egmOf(answers, result.intent), suggested: false })
    }
  }
  return out
}

// A change to the answers: one switch flipped, or the worker picked.
export function helperAnswersPatch(answers: EngineerAnswers, change: { switch: HelperSwitchKey; on: boolean } | { worker: string } | { qqMode: QQMode | '' }): EngineerAnswers {
  if ('worker' in change) return { ...answers, worker: change.worker }
  if ('qqMode' in change) return { ...answers, qqMode: change.qqMode }
  return { ...answers, [change.switch]: change.on }
}

// QQloop's "checks" (code, visual or both) on the phone: only where the PC's card offers them, and only with QQloop on.
export const helperQqMode = (view: PhoneHelperView, answers: Pick<EngineerAnswers, 'qqMode'>, qqloopOn: boolean): QQMode | '' | undefined => (qqloopOn && view.visualOffered ? qqModeOf(answers.qqMode) ?? '' : undefined)

// What a phone may send back of the helper settings: only what the owner set (an unset one follows the brief, as on the PC).
export function phoneHelperAnswers(o: Record<string, unknown>): Partial<EngineerAnswers> {
  const out: Partial<EngineerAnswers> = {}
  const worker = text(o.worker, 60)
  if (worker && /^[A-Za-z0-9_.:-]+$/.test(worker)) out.worker = worker
  for (const k of ['research', 'qqloop', 'conceptReview', 'fiveWhys', 'tms', 'egm'] as const) if (typeof o[k] === 'boolean') out[k] = o[k] as boolean
  const mode = o.qqMode === '' ? '' : qqModeOf(o.qqMode)
  if (mode !== undefined) out.qqMode = mode
  return out
}

// The PC's own check of a worker a phone named: one of the roster the card listed (or "let it decide"). Anything else
// is dropped, so the brief keeps the suggestion.
export const phoneWorkerOk = (name: string | undefined, roster: readonly Pick<Worker, 'name'>[]): boolean => !name || name === WORKER_AUTO || roster.some((w) => w.name === name)
