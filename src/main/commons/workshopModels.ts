// The Workshop's model lists and where a picked model runs (2 Dec 2026). Pure: no Electron, no file or network; the
// flow (index.ts) asks it, commonsFlow.ts hands it what this PC has, and tests/commonsFlow/workshopModels.test.mjs
// loads it with stubs.
//
// The owner (2 Dec 2026, typed in Evani.Dev, with a picture of the Reviewer list offering only Opus 5.5 and Fable 5.2):
// "every single AI model that can should be available. So, I've got DeepSeek, for example. [...] Anything in our AI, uh,
// capacity. That has the capability should be allowed. The criteria for the trust submission was that the reviewer
// always had to be a certain level. Right? But I can't even see the open AI models in here".
// Why it showed only Claude: the lists were the project's Claude helper types, kept only when their model was an
// Anthropic one on the trusted list (draftModelsOf before this file). The owner's ChatGPT accounts and his model
// providers and Evani Cloud models were never read.
//
// Now:
// - The Designer's list: every model this PC can run for a column and that can do the work (use tools and see
//   pictures): the project's Claude helper types (Settings' Worker models, so a switched-off one is absent), each signed-in
//   ChatGPT account's models a tab may start (tabModelChoices: the ones on), and the owner's model providers and Evani
//   Cloud models a tab may start (not "own" local servers, which a tab can't start; not chat-only ones).
// - The Reviewer's list: only models on TRUSTED_MODELS (REPO-09; the list is never loosened here) that Evani.App can
//   attest from its own record of the session: Claude on Anthropic's own service, OpenAI on a ChatGPT sign-in. A model
//   provider's session is never attested (commonsAttestCore.ts endpoint), so none of those is offered as a Reviewer.
// - Picking spends nothing: a pick is only the column's setting. A model on a paid account (Evani Cloud credit, a paid
//   key) is marked so, and its start goes through the tab's existing card for that account (tabAbilitiesCore runGate:
//   the owner's own Yes; TOOL-11, ASK-27). A ChatGPT plan's or Claude plan's own allowance asks nothing (TOOL-30).
// - An OpenAI start only ever comes from the owner's own pick in these lists (the column's settings); nothing here picks
//   one by itself, and no other route to OpenAI is added.
//
// A column keeps its model as one string (ColumnSettings.model / reviewer_model, SEAT_MODEL_RE):
//   "opus@5.5" / "opus"        a Claude model (its family, at a version)
//   "openai:<model id>"        a ChatGPT account's model ("openai:gpt-6.1-sol"); the account is found when it starts
//   "provider:<model>"         a model provider's or Evani Cloud model, by its model name ("provider:deepseek-v4")
// No account id ever goes into it (the tab sees names only).

import { trustedModelOf, TRUSTED_MODELS } from '../../../platform/protocol/commonsTrust.ts'
import type { TrustedList } from '../../../platform/protocol/commonsQuality.ts'

export const SEAT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
// The Claude families a Designer may be (any version the project's helper types run).
export const CLAUDE_FAMILIES = ['opus', 'fable', 'sonnet', 'haiku'] as const
const CLAUDE_RE = /^([a-z]{2,20})(?:@(\d{1,3})\.(\d{1,3}))?$/
const OPENAI_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/
const PROVIDER_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$/
export const OPENAI_PREFIX = 'openai:'
export const PROVIDER_PREFIX = 'provider:'
// Every form a column's model may take (the records' own check uses the same pattern: commonsRecords.ts SETTINGS_MODEL_RE).
export const SEAT_MODEL_RE = /^(?:[a-z]{2,20}(?:@\d{1,3}\.\d{1,3})?|openai:[A-Za-z0-9][A-Za-z0-9._-]{0,59}|provider:[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79})$/

export type SeatKind = 'anthropic' | 'openai' | 'provider'

// One row of a list, as the tab draws it.
export interface DraftModel {
  model: string
  name: string
  efforts: string[]
  // Added 2 Dec 2026 (an older tab ignores them):
  provider?: SeatKind
  trusted?: boolean // on TRUSTED_MODELS, so it may also review
  spends?: boolean // runs on a paid account: its start asks the owner first (nothing is spent on a pick)
  note?: string // a few plain words beside its name ("not on the trusted list", "uses credit: asks you first")
  why?: string // the longer plain words for its tooltip
}

// What this PC has besides the Claude helper types (commonsFlow.ts reads them; names only, never an account id).
export interface OpenAiSource {
  account: string // the account's name, as the tab's start names it
  models: { id: string; name: string; efforts: string[]; images?: boolean }[]
}
export interface ProviderSource {
  account: string // the account's name (a model provider, or one Evani Cloud model)
  model: string // the model it runs (its own id at that provider)
  label: string // its name as Settings shows it
  spends: boolean // Evani Cloud credit, or a hosted server with a paid key
  tools: boolean // admitted for agent work (its tool calls verified, or Evani Cloud's admission)
  images: boolean // it can look at pictures (the reference, its own renders)
}
export interface WorkshopSources {
  openai?: OpenAiSource[]
  providers?: ProviderSource[]
}

// Where a seat's helper starts: the account (by name) and, on a ChatGPT account, the model id and effort.
export interface SeatRoute {
  account: string
  model?: string
  effort?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')
const efforts = (v: unknown): string[] => SEAT_EFFORTS.filter((e) => Array.isArray(v) && v.includes(e))

// Which kind of model a column's setting names, or null when it isn't one.
export function seatKindOf(model: unknown): SeatKind | null {
  if (typeof model !== 'string' || !SEAT_MODEL_RE.test(model)) return null
  if (model.startsWith(OPENAI_PREFIX)) return 'openai'
  if (model.startsWith(PROVIDER_PREFIX)) return 'provider'
  return 'anthropic'
}

const versionOk = (have: readonly number[], min: string): boolean => {
  if (min === '') return true
  const m = /^(\d{1,3})(?:\.(\d{1,3}))?$/.exec(min)
  if (!m || !have.length) return false
  const [a, b] = [have[0], have[1] ?? 0]
  return a > Number(m[1]) || (a === Number(m[1]) && b >= Number(m[2] ?? 0))
}

// Is this column setting a model the trusted list takes as a Reviewer, from the provider Evani.App attests it on? A
// Claude family with no version counts only when its whole family is trusted (as before: the helper type it runs on is
// checked at its start). A model provider's never is (its session is never attested).
export function trustedSeat(model: unknown, list: TrustedList = TRUSTED_MODELS as unknown as TrustedList): boolean {
  const kind = seatKindOf(model)
  if (kind === null || kind === 'provider') return false
  const models = isObj(list) && Array.isArray(list.models) ? list.models : []
  if (kind === 'openai') {
    const t = trustedModelOf((model as string).slice(OPENAI_PREFIX.length))
    return t.ok && t.provider === 'openai' && models.some((m) => isObj(m) && m.provider === 'openai' && m.family === t.family)
  }
  const m = CLAUDE_RE.exec(model as string)!
  const entry = models.find((x) => isObj(x) && x.provider === 'anthropic' && x.family === m[1])
  if (!entry || typeof entry.min !== 'string') return false
  if (m[2] === undefined) return true // the family's helper type is checked against the list when it starts (as before)
  return versionOk([Number(m[2]), Number(m[3])], entry.min)
}

const UNTRUSTED_NOTE = 'not on the trusted list'
const UNTRUSTED_WHY = 'Made by a model outside the trusted list: a trusted Reviewer must score and pass it before it can go to Evani.app for your approval.'
const SPENDS_NOTE = 'paid: asks you first'
const SPENDS_WHY = 'Runs on a paid account (Evani Cloud credit or a paid key). Picking it costs nothing; its first start asks you on a card before anything is spent.'
const PROVIDER_WHY = 'Your own model provider: Evani.App can’t confirm its model from its own records, so a brand-new item’s first version made with it stays your own version.'

// The Designer's and the Reviewer's lists. `workers`: the tab's accounts list's helper types (a name, its model as
// "family@major.minor" and its effort), already only the ones switched on in Settings. Claude first (newest first), then
// each ChatGPT account's models, then the model providers'.
export function workshopModelsOf(workers: unknown, list: TrustedList, sources: WorkshopSources | null | undefined): { designer: DraftModel[]; reviewer: DraftModel[] } {
  const claude = new Map<string, { family: string; major: number; minor: number; efforts: Set<string> }>()
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!isObj(w) || typeof w.model_identity !== 'string') continue
    const who = /^([a-z]{2,20})@(\d{1,3})\.(\d{1,3})$/.exec(w.model_identity)
    if (!who || !(CLAUDE_FAMILIES as readonly string[]).includes(who[1])) continue
    const key = `${who[1]}@${Number(who[2])}.${Number(who[3])}`
    const row = claude.get(key) ?? { family: who[1], major: Number(who[2]), minor: Number(who[3]), efforts: new Set<string>() }
    if (typeof w.effort === 'string' && (SEAT_EFFORTS as readonly string[]).includes(w.effort)) row.efforts.add(w.effort)
    claude.set(key, row)
  }
  const designer: DraftModel[] = [...claude.entries()]
    .sort((a, b) => b[1].major - a[1].major || b[1].minor - a[1].minor || a[0].localeCompare(b[0]))
    .map(([model, r]) => {
      const trusted = trustedSeat(model, list)
      return { model, name: `${r.family.charAt(0).toUpperCase()}${r.family.slice(1)} ${r.major}.${r.minor}`, efforts: SEAT_EFFORTS.filter((e) => r.efforts.has(e)), provider: 'anthropic' as const, trusted, ...(trusted ? {} : { note: UNTRUSTED_NOTE, why: UNTRUSTED_WHY }) }
    })
  const seen = new Set(designer.map((m) => m.model))
  for (const a of Array.isArray(sources?.openai) ? sources!.openai : []) {
    if (!isObj(a) || !str(a.account, 80)) continue
    for (const c of Array.isArray(a.models) ? a.models : []) {
      if (!isObj(c)) continue
      const id = str(c.id, 60)
      if (!OPENAI_ID_RE.test(id) || c.images === false) continue
      const model = `${OPENAI_PREFIX}${id}`
      if (seen.has(model)) continue
      seen.add(model)
      const trusted = trustedSeat(model, list)
      designer.push({ model, name: str(c.name, 60) || id, efforts: efforts(c.efforts), provider: 'openai', trusted, ...(trusted ? {} : { note: UNTRUSTED_NOTE, why: UNTRUSTED_WHY }) })
    }
  }
  for (const p of Array.isArray(sources?.providers) ? sources!.providers : []) {
    if (!isObj(p) || !str(p.account, 80) || p.tools !== true || p.images !== true) continue
    const id = str(p.model, 80)
    if (!PROVIDER_MODEL_RE.test(id)) continue
    const model = `${PROVIDER_PREFIX}${id}`
    if (seen.has(model)) continue
    seen.add(model)
    const spends = p.spends === true
    designer.push({ model, name: str(p.label, 60) || id, efforts: [], provider: 'provider', trusted: false, ...(spends ? { spends: true } : {}), note: spends ? `${UNTRUSTED_NOTE} · ${SPENDS_NOTE}` : UNTRUSTED_NOTE, why: `${UNTRUSTED_WHY} ${PROVIDER_WHY}${spends ? ` ${SPENDS_WHY}` : ''}` })
  }
  const reviewer = designer.filter((m) => m.trusted === true).map((m) => ({ ...m }))
  return { designer, reviewer }
}

// Where a column's seat runs: a ChatGPT account (signed in, with that model on) or a model provider's account that runs
// that model, by name. A Claude model has none (its helper type sets it). Never another model in its place: when none
// runs it now, `why` says so plainly and nothing starts.
export function seatRouteOf(model: string, effort: string, sources: WorkshopSources | null | undefined): { route: SeatRoute } | { why: string } | null {
  const kind = seatKindOf(model)
  if (kind === null || kind === 'anthropic') return null
  if (kind === 'openai') {
    const id = model.slice(OPENAI_PREFIX.length)
    for (const a of Array.isArray(sources?.openai) ? sources!.openai : []) {
      const c = (Array.isArray(a?.models) ? a.models : []).find((x) => x && x.id === id && x.images !== false)
      if (!c || !str(a.account, 80)) continue
      const own = efforts(c.efforts)
      const e = own.length === 0 || own.includes(effort) ? effort : own.includes('high') ? 'high' : own[own.length - 1]
      return { route: { account: str(a.account, 80), model: id, effort: e } }
    }
    return { why: `No signed-in ChatGPT account has ${id} switched on now: sign one in, or switch the model on in Settings, then press Go again. Nothing was moved to another model` }
  }
  const id = model.slice(PROVIDER_PREFIX.length)
  const p = (Array.isArray(sources?.providers) ? sources!.providers : []).find((x) => x && x.model === id && x.tools === true && x.images === true && str(x.account, 80))
  if (!p) return { why: `None of your model providers runs ${id} now (or it isn’t admitted for agent work with pictures): check it in Settings › Models, then press Go again. Nothing was moved to another model` }
  return { route: { account: str(p.account, 80) } }
}

// A column setting in the owner's words ("Opus 5.5", "GPT-6.1-Sol", "DeepSeek V4"), from the lists when they name it.
export function seatModelName(model: string, lists?: readonly (readonly DraftModel[] | null | undefined)[]): string {
  for (const l of lists ?? []) {
    const r = Array.isArray(l) ? l.find((x) => x.model === model) : undefined
    if (r) return r.name
  }
  if (model.startsWith(OPENAI_PREFIX)) return model.slice(OPENAI_PREFIX.length)
  if (model.startsWith(PROVIDER_PREFIX)) return model.slice(PROVIDER_PREFIX.length)
  const [family, version] = model.split('@')
  const name = family ? `${family.charAt(0).toUpperCase()}${family.slice(1)}` : model
  return version ? `${name} ${version}` : name
}
