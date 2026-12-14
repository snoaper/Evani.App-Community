// Evani.commons "Build your own scene" (tab 1.5.150): which model and effort a scene's AI helper runs on. Pure (no
// Electron): the desk (src/main/commonsSceneDeskCore.ts) and the wiring (commonsSceneWiring.ts) use it, and
// tests/commonsSceneModel.test.mjs loads it alone. docs/evani-commons.md 5.28.
//
// The owner (typed in Evani.Dev's chat, relayed, 2026-11-25, with a picture of the scene window's chat box): "I need to
// be ever select the model." The choices are the ones a column's model list offers (the tab's models.js: Evani.App's
// accounts ability, `workers` = the project's Claude helper types, already limited to the models switched on in
// Settings, and per signed-in OpenAI account its `choices`, the Auto-mode models and efforts that are on). A pick is
// the same value a column keeps: a helper type's roster name ("opus-high") or "openai:<account>|<model id>|<effort>".
// An OpenAI pick is only ever the owner's own: the default is always a Claude helper type.
//
// A chosen model that can't run now (its weekly allowance used up on every Claude account, no Claude account signed
// in, the OpenAI account signed out or switched off) is never swapped for another: the scene's chat says so plainly and
// no helper starts.

import { claudeStartRefusal, providerOf, type AccountReading } from './accountPolicy'
import { modelNoRoomNow, modelOnlyOut, modelOnlyReset } from './modelFallback'

export const SCENE_AI_ROSTER_RE = /^[a-z][a-z0-9]*-(minimal|low|medium|high|xhigh|max|ultra)$/ // models.js WORKER_RE
const OPENAI = 'openai:'
const IDENTITY_RE = /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/
const EFFORT_ORDER = ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal'] // strongest first, as models.js
// Today's helper (before 1.5.150, commonsSceneWiring.ts HELPER_EFFORTS): the newest Opus 5.5 or later, high effort first.
export const SCENE_DEFAULT_FAMILY = 'opus'
export const SCENE_DEFAULT_MIN = [5, 5] as const
export const SCENE_DEFAULT_EFFORTS = ['high', 'xhigh', 'medium', 'max'] as const

// What a scene keeps: the pick and its words (so the window can say it even when Settings no longer lists it).
export interface SceneAi {
  pick: string
  label: string
}
// One choice for the scene window's two lists: `model` is the Model list's entry, `effort` the Effort list's.
export interface SceneModelChoice {
  pick: string
  kind: 'claude' | 'openai'
  model: string // the model's words ("Opus 5.5", "GPT-6.1 · Work")
  effort: string // '' when the model has no effort of its own
  label: string // "Opus 5.5 high"
  identity?: string // a Claude helper type's model as family@major.minor, when Evani.App can tell it
  account?: string // an OpenAI pick's account
  modelId?: string // an OpenAI pick's model id
}

const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const rank = (e: string): number => {
  const i = EFFORT_ORDER.indexOf(e)
  return i < 0 ? EFFORT_ORDER.length : i
}

// "openai:<account>|<model>|<effort>" → its parts (the account may hold anything but the last two bars); null otherwise.
export function parseOpenaiPick(v: unknown): { account: string; model: string; effort: string } | null {
  const s = typeof v === 'string' ? v : ''
  if (!s.startsWith(OPENAI) || s.length > 200) return null
  const p = s.slice(OPENAI.length).split('|')
  if (p.length < 3) return null
  const effort = p.pop() as string
  const model = p.pop() as string
  const account = p.join('|')
  return account && model && /^[A-Za-z0-9._:-]{1,60}$/.test(model) && /^[a-z]{0,20}$/.test(effort) ? { account, model, effort } : null
}
export const isScenePick = (v: unknown): v is string => typeof v === 'string' && (SCENE_AI_ROSTER_RE.test(v) || parseOpenaiPick(v) !== null)

// A kept or sent { pick, label }; null when it isn't one (an older scene has none: today's default).
export function readSceneAi(v: unknown): SceneAi | null {
  if (!isObj(v) || !isScenePick(v.pick)) return null
  return { pick: v.pick, label: str(v.label, 80) || v.pick }
}

// The choices, from the accounts ability's answer ({ accounts, workers }), in the column list's order: Claude helper
// types grouped by model (strongest effort first), then each signed-in OpenAI account's models.
export function sceneModelChoices(list: unknown): SceneModelChoice[] {
  const l = isObj(list) ? list : {}
  const out: SceneModelChoice[] = []
  const seen = new Set<string>()
  for (const w of Array.isArray(l.workers) ? l.workers : []) {
    if (!isObj(w)) continue
    const name = str(w.name, 40)
    if (!SCENE_AI_ROSTER_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    const effort = str(w.effort, 20) || (SCENE_AI_ROSTER_RE.exec(name)?.[1] ?? '')
    const model = str(w.model, 60) || name.replace(/-[a-z]+$/, '')
    const identity = typeof w.model_identity === 'string' && IDENTITY_RE.test(w.model_identity) ? w.model_identity : undefined
    out.push({ pick: name, kind: 'claude', model, effort, label: effort ? `${model} ${effort}` : model, ...(identity ? { identity } : {}) })
  }
  const groups: string[] = []
  for (const c of out) if (!groups.includes(c.model)) groups.push(c.model)
  const claude = groups.flatMap((g) => out.filter((c) => c.model === g).sort((a, b) => rank(a.effort) - rank(b.effort)))
  const openai: SceneModelChoice[] = []
  for (const a of Array.isArray(l.accounts) ? l.accounts : []) {
    if (!isObj(a) || a.kind !== 'openai' || a.signedIn !== true || !Array.isArray(a.choices)) continue
    const account = str(a.name, 80)
    if (!account || account.includes('\n')) continue
    for (const c of a.choices) {
      if (!isObj(c)) continue
      const id = str(c.id, 60)
      if (!/^[A-Za-z0-9._:-]{1,60}$/.test(id)) continue
      const name = str(c.name, 60) || id
      const efforts = (Array.isArray(c.efforts) ? c.efforts : []).map((e) => str(e, 20)).filter((e) => /^[a-z]{1,20}$/.test(e)).sort((x, y) => rank(x) - rank(y))
      for (const e of efforts.length ? efforts : ['']) {
        const pick = `${OPENAI}${account}|${id}|${e}`
        if (seen.has(pick)) continue
        seen.add(pick)
        openai.push({ pick, kind: 'openai', model: `${name} · ${account}`, effort: e, label: `${name}${e ? ` ${e}` : ''} · ${account}`, account, modelId: id })
      }
    }
  }
  return [...claude, ...openai]
}

// Today's default: the newest Opus 5.5 or later, high effort first (then extra-high, medium, max). Never OpenAI.
export function sceneDefaultChoice(choices: readonly SceneModelChoice[]): SceneModelChoice | null {
  for (const effort of SCENE_DEFAULT_EFFORTS) {
    const fit = choices
      .filter((c) => c.kind === 'claude' && c.effort === effort && c.identity)
      .map((c) => ({ c, m: IDENTITY_RE.exec(c.identity as string)! }))
      .filter((x) => x.m[1] === SCENE_DEFAULT_FAMILY && (Number(x.m[2]) > SCENE_DEFAULT_MIN[0] || (Number(x.m[2]) === SCENE_DEFAULT_MIN[0] && Number(x.m[3]) >= SCENE_DEFAULT_MIN[1])))
      .sort((a, b) => Number(b.m[2]) - Number(a.m[2]) || Number(b.m[3]) - Number(a.m[3]))
    if (fit[0]) return fit[0].c
  }
  return null
}

// The model a scene's helper runs on: its own pick when Settings still lists it, else (no pick) today's default.
// A pick Settings no longer lists is never swapped for another: `off` says so.
export function sceneChoiceFor(ai: SceneAi | null, choices: readonly SceneModelChoice[]): { choice: SceneModelChoice } | { off: string } {
  if (ai) {
    const c = choices.find((x) => x.pick === ai.pick)
    if (c) return { choice: c }
    return { off: `${ai.label} isn’t switched on in Settings any more` }
  }
  const def = sceneDefaultChoice(choices)
  return def ? { choice: def } : { off: 'no helper type of this project runs Opus 5.5 or newer (switch one on in Settings, or pick another model above)' }
}

// "opus@5.5" → "claude-opus-5-5" (the id the bundle's readings are matched by); null when it can't be told.
export function claudeModelIdOf(identity: string | undefined): string | null {
  const m = identity ? IDENTITY_RE.exec(identity) : null
  return m ? `claude-${m[1]}-${Number(m[2])}-${Number(m[3])}` : null
}

const dayWords = (t: number): string => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

// Why the chosen model can't run right now, in plain words; null: it can (or nothing says it can't: an account with no
// reading yet is "maybe", and the helper host still has the last word). Claude: the bundle's readings, as the Fable→Opus
// fallback reads them (modelFallback.ts), so a pick this says may run is never moved to another model there.
export function sceneModelProblem(choice: SceneModelChoice, o: { readings: readonly AccountReading[]; now: number; pauseAt?: number; accounts?: unknown }): string | null {
  if (choice.kind === 'openai') {
    const list = isObj(o.accounts) && Array.isArray(o.accounts.accounts) ? o.accounts.accounts : null
    if (!list) return null
    const a = list.find((x) => isObj(x) && x.name === choice.account) as Record<string, unknown> | undefined
    if (!a) return `the account “${choice.account}” isn’t on this computer any more`
    if (a.signedIn !== true) return `the account “${choice.account}” is signed out`
    return null
  }
  const id = claudeModelIdOf(choice.identity)
  const claude = o.readings.filter((a) => providerOf(a) === 'claude' && !a.paidKey)
  if (!claude.length) return null
  if (claude.every((a) => a.status === 'signed-out')) return 'no Claude account is signed in on this computer'
  if (!id) return null
  if (modelOnlyOut(id, claude, o.now, o.pauseAt) || modelNoRoomNow(id, claude, o.now, o.pauseAt)) {
    const at = modelOnlyReset(id, claude, o.now)
    return `${choice.model}’s weekly allowance is used up on every Claude account${at ? ` (it resets ${dayWords(at)})` : ''}`
  }
  // Only what Claude itself would refuse on every account (claudeStartRefusal, the last check before any Claude start):
  // a reading that can't be refreshed just now, or a sign-in check that hasn't answered, is never a refusal.
  const refusals = claude.map((a) => claudeStartRefusal(a, id))
  if (refusals.every((r) => r !== undefined)) return refusals.find((r, i) => claude[i].status !== 'signed-out') ?? (refusals[0] as string)
  return null
}

// The scene chat's plain notice when the chosen model can't run: his message is kept, nothing started on another model.
export function cantRunWords(label: string, why: string): string {
  return `${label} can’t run right now: ${why}. Your message is saved, and no AI helper was started on another model. Pick another model above and send again, or send again once it can run.`
}
