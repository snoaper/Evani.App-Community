// The shared picker for the small background model calls that name a fixed model. The rule, its
// ladder and its limits: see REPO-30 (src/shared/bible/repo.ts). Claude Haiku, Sonnet and Opus only,
// so it never lands on another provider (SAFE-14); `userModel`, a route and `keepModel` calls never
// come here (runModelCore.ts decides).
//
// Plain logic, no runtime imports beyond other shared files: tests/modelLadder.test.mjs loads it.

import { catalogModelName, findModel, type CatalogList } from './modelCatalog'
import { familyOf, modelMode, modelOn, versionOf, type Family, type ModelToggles } from './modelToggles'

// Cheapest first.
const LADDER: Family[] = ['haiku', 'sonnet', 'opus']
const FAMILY_NAME: Record<Family, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' }

export interface LadderRung {
  id: string // passed to `claude --model`
  family: Family
  name: string // "Sonnet 5.5"
}

export interface LadderPlan {
  wanted: string // the model the call named
  wantedName: string // "Haiku", or "Haiku 4.5" for an exact id
  wantedOn: boolean // the first choice is switched on (it is then the first rung)
  rungs: LadderRung[] // what to try, in order; empty: nothing is switched on
}

// A call this applies to names a Claude model: a bare alias ("haiku") or a Claude id. Anything else
// (a model of the user's own, an OpenAI model) is none of the ladder's business.
export function ladderFamily(wanted: string | undefined): Family | undefined {
  if (!wanted) return undefined
  const s = wanted.trim().toLowerCase()
  if (!s || (!(s === 'haiku' || s === 'sonnet' || s === 'opus') && !s.startsWith('claude-'))) return undefined
  return familyOf(s)
}

const isAlias = (s: string) => s === 'haiku' || s === 'sonnet' || s === 'opus'

// The ladder for a call that wants `wanted`, or null when the ladder doesn't apply to it.
export function modelLadder(list: CatalogList | null, t: ModelToggles, wanted: string): LadderPlan | null {
  const fam = ladderFamily(wanted)
  if (!fam) return null
  const asked = wanted.trim()
  const exact = !isAlias(asked.toLowerCase())
  const wantedName = exact ? catalogModelName(asked) : FAMILY_NAME[fam]
  const rungs: LadderRung[] = []
  let wantedOn = false
  for (const f of LADDER.slice(LADDER.indexOf(fam))) {
    let pick: LadderRung | undefined
    if (list) {
      const on = list.models
        .filter((m) => m.id.toLowerCase().startsWith('claude-') && familyOf(m.id) === f && modelMode(m.id, t) === 'auto' && modelOn(list, t, m.id))
        .sort((a, b) => versionOf(b.id) - versionOf(a.id))
      // An exact model that is on stays itself, not its newest sibling.
      const same = f === fam && exact ? on.find((m) => m.id === asked) : undefined
      const m = same ?? on[0]
      if (m) pick = { id: m.id, family: f, name: findModel(list, m.id)?.name ?? catalogModelName(m.id) }
    } else {
      const id = f === fam && exact ? asked : f // no list known yet: the name itself
      if (modelMode(id, t) === 'auto') pick = { id, family: f, name: id === f ? FAMILY_NAME[f] : catalogModelName(id) }
    }
    if (!pick) continue
    if (f === fam) wantedOn = !exact || pick.id === asked
    rungs.push(pick)
  }
  return { wanted: asked, wantedName, wantedOn, rungs }
}

export const NO_MODEL_ON = 'No Claude model is switched on for this in Settings > Chat & agents > Models (Haiku, Sonnet or Opus), so it didn’t run. Switch one on and try again.'

// Errors that mean "that model can't be reached" (not there, overloaded, a rate or usage limit on
// it), as Claude Code words them. Never a refusal of Evani.App's own (off in Settings, stopped, paused).
const UNREACHABLE =
  /overloaded|\b(?:429|503|529)\b|rate[ -]?limit|usage limit|limit (?:reached|hit|exceeded)|out of (?:extra )?usage|too many requests|capacity|temporarily unavailable|service unavailable|unavailable (?:right now|for)|(?:selected|requested) model|model[^.\n]{0,60}(?:not found|not available|unavailable|does not exist|doesn['’]t exist|may not exist|invalid|unknown|deprecated|retired)|(?:not found|unknown|invalid)[^.\n]{0,30}model|issue with the selected model/i
const OWN_REFUSAL = /switched off|is off in Settings|is manual in Settings|It was stopped|once Evani\.App is back|stopped\./i

export function isUnreachable(message: string): boolean {
  return UNREACHABLE.test(message) && !OWN_REFUSAL.test(message)
}

// A reply that arrived but is `claude -p --output-format json`'s error about the model: its words, else null.
export function unreachableReply(stdout: string): string | null {
  const text = stdout.trim()
  if (!text.startsWith('{')) return null
  try {
    const r = JSON.parse(text) as { is_error?: unknown; result?: unknown }
    return r && r.is_error === true && typeof r.result === 'string' && isUnreachable(r.result) ? r.result : null
  } catch {
    return null
  }
}

// What the caller can show when the first choice wasn't what ran.
export interface LadderChoice {
  wanted: string // "Haiku"
  used: string // "Sonnet 5.5"
  usedId: string
  because: string // "Haiku is off" / "Haiku couldn’t be reached"
  note: string // "Sonnet 5.5 was used because Haiku is off."
}

export function ladderChoice(plan: LadderPlan, used: LadderRung, unreached: readonly LadderRung[]): LadderChoice | undefined {
  const clauses = [...(plan.wantedOn ? [] : [`${plan.wantedName} is off`]), ...unreached.map((r) => `${r.name} couldn’t be reached`)]
  if (!clauses.length) return undefined
  const because = clauses.join(' and ')
  return { wanted: plan.wantedName, used: used.name, usedId: used.id, because, note: `${used.name} was used because ${because}.` }
}

// "Reviewed with Sonnet 5.5 because Haiku is off" (the verb is the job's: "Reviewed", "Named", ...).
export const reviewedWith = (verb: string, c: { used: string; because: string }): string => `${verb} with ${c.used} because ${c.because}`

export interface LadderRun<T> {
  plan: LadderPlan
  run: (model: string) => Promise<T>
  // A run that came back but says its model couldn't be reached (a JSON error reply): its words, else null.
  failed?: (value: T) => string | null
  onChoice?: (c: LadderChoice) => void
}

// Run on the first rung; on "can't be reached" try the next, and so on. Any other failure stops at
// once. No rung switched on: NO_MODEL_ON. Every rung unreachable: a plain error naming the last.
export async function runOnLadder<T>(o: LadderRun<T>): Promise<T> {
  const { plan } = o
  if (!plan.rungs.length) throw new Error(NO_MODEL_ON)
  const unreached: LadderRung[] = []
  let last = ''
  for (const rung of plan.rungs) {
    try {
      const value = await o.run(rung.id)
      const bad = o.failed?.(value)
      if (bad) {
        unreached.push(rung)
        last = bad
        continue
      }
      const choice = ladderChoice(plan, rung, unreached)
      if (choice) o.onChoice?.(choice)
      return value
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (!isUnreachable(message)) throw e
      unreached.push(rung)
      last = message
    }
  }
  const tried = unreached.map((r) => r.name).join(', ')
  throw new Error(`None of the switched-on models could be reached just now (${tried}). ${last.replace(/\s+/g, ' ').slice(0, 200)}`.trim())
}
