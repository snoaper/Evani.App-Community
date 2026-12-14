// Evani.commons trusted models (docs/evani-commons.md section 4; Bible REPO-09). Pure, no imports: the server, Evani.App
// and the tests use the same list and the same reading of a trust record.
//
// The owner (Chris, 2026-11-17, typed in Evani.Dev's chat, passed on by its orchestrator): "We need to change how
// Evani.commons works. I actually want to remove the server authentication. What I'd rather do is have the app
// authenticate through trusted helpers, with the AI worker. So, for example, Anthropic, OpenAI, they are trusted
// providers. As long as we're using the frontier models, then we trust the result, and we must use the reference images.
// [...] everything from the application gets uploaded towards the website. As a user upload and it still goes via myself,
// for approval inside the website as well." And: only people using the trusted models can work on the certified items;
// others may still make their own versions with their own button, but cannot put them on the certified ones. His card in
// this project the same day: "Yes, do it now as part of this release".
//
// So the server no longer renders, re-scores or checks a signed review. A version reaches Evani.app only with a trust
// record (Evani.Dev's tab 1.5.88, `trust` on evani.commons.autoShare / share): the model that scored it is on
// TRUSTED_MODELS, it was scored against the item's locked reference and its certified reference prompt, and it waits for
// the owner's approval on the website (approval "owner": nothing approves it but him).
//
// His refinement the same day (see REPO-29, his words there): only the reviewer must be trusted (the maker's model is recorded and shown, not restricted;
// a new item's first version too since his card of 2 Dec 2026, "Should designs made by models outside the trusted list, like DeepSeek, be shareable on the website when a trusted model reviews them?": "Yes, a trusted reviewer is enough": its maker
// need not be trusted but must be the one Evani.App's own record saw, firstMakerProblem), and every send names
// the item's certified reference prompt (prompt_id, prompt_version) and its locked reference (reference_sha256). A prompt's
// version moves only by the owner's own action on the server (a new reference and prompt), never by a send.

// THE trusted-model list. Exactly the JSON object of Evani.Dev's tools/evani-commons-tab/trusted-models.js (the tab's copy,
// shipped with it): tests/commonsTrustedModels.test.mjs fails when the two say different things. Edit both together.
// provider: "anthropic" | "openai"; family: the model's family word, lower case; name: plain words; min: the lowest
// trusted version "major.minor" ("" = every version of that family).
export const TRUSTED_MODELS = {
  version: 1,
  models: [
    { provider: 'anthropic', family: 'opus', name: 'Claude Opus', min: '5.5' },
    { provider: 'anthropic', family: 'fable', name: 'Claude Fable', min: '5.1' },
    { provider: 'openai', family: 'sol', name: 'OpenAI Sol', min: '6.1' },
    { provider: 'openai', family: 'astra', name: 'OpenAI Astra', min: '' }
  ]
} as const

export type TrustedProvider = (typeof TRUSTED_MODELS.models)[number]['provider']

const verOf = (s: string): number[] => (s.trim() ? s.trim().split('.').map(Number) : [])

// The same list in the shape the older code reads (Evani.App's autoShare, the tab's own copy before 1.5.88): min null is
// every version of that family.
export const TRUSTED_REVIEWERS: readonly { family: string; min: readonly number[] | null }[] = TRUSTED_MODELS.models.map((m) => ({ family: m.family, min: m.min ? verOf(m.min) : null }))

// "Claude Opus 5.5 or newer, Claude Fable 5.1 or newer, OpenAI Sol 6.1 or newer, OpenAI Astra (any version)".
export const TRUSTED_WORDS = TRUSTED_MODELS.models.map((m) => `${m.name}${m.min ? ` ${m.min} or newer` : ' (any version)'}`).join(', ')

// Model families the reading below knows, trusted or not (to tell when two names are different models).
const KNOWN_FAMILIES = new Set<string>(['opus', 'fable', 'sonnet', 'haiku', 'sol', 'astra', 'terra', 'luna', ...TRUSTED_MODELS.models.map((m) => m.family)])

// A model's family and version from any way it is written ("Opus 5.5 xhigh", "claude-opus-5-5", "claude-opus-5-5-20261101",
// "gpt-6.1-sol", "Astra"): words split on anything not a letter or digit and on letter/digit edges; the family word is the
// first known one; its version the run of numbers right after it, else right before it (a date-like number of 1000 or more
// is skipped). null: no known family in it.
export function modelFamilyVersion(text: unknown): { family: string; version: number[] } | null {
  if (typeof text !== 'string' || !text.trim() || text.length > 120) return null
  const words = text.toLowerCase().match(/[a-z]+|[0-9]+/g) ?? []
  const num = (w: string | undefined) => w !== undefined && /^[0-9]+$/.test(w)
  for (let i = 0; i < words.length; i++) {
    if (!KNOWN_FAMILIES.has(words[i])) continue
    const after: number[] = []
    for (let j = i + 1; num(words[j]); j++) if (Number(words[j]) < 1000) after.push(Number(words[j]))
    const before: number[] = []
    for (let j = i - 1; num(words[j]); j--) if (Number(words[j]) < 1000) before.unshift(Number(words[j]))
    return { family: words[i], version: (after.length ? after : before).slice(0, 3) }
  }
  return null
}

const cmpVer = (a: readonly number[], b: readonly number[]): number => {
  for (let k = 0; k < Math.max(a.length, b.length); k++) {
    const d = (a[k] ?? 0) - (b[k] ?? 0)
    if (d) return d
  }
  return 0
}

// Is this model on the trusted list? { ok, provider, family, name } or why not, in plain words. A listed family with no
// version written isn't trusted unless every version counts (Astra).
export function trustedModelOf(model: unknown): { ok: true; provider: TrustedProvider; family: string; name: string } | { ok: false; why: string; provider?: TrustedProvider; family?: string } {
  const raw = typeof model === 'string' ? model.trim() : ''
  if (!raw) return { ok: false, why: 'no model was recorded' }
  const fv = modelFamilyVersion(raw)
  const t = fv ? TRUSTED_MODELS.models.find((m) => m.family === fv.family) : undefined
  if (!fv || !t) return { ok: false, why: `“${raw.slice(0, 60)}” isn’t on the trusted list (${TRUSTED_WORDS})` }
  const base = { provider: t.provider as TrustedProvider, family: t.family }
  if (!t.min) return { ok: true, ...base, name: t.name }
  if (!fv.version.length) return { ok: false, ...base, why: `“${raw.slice(0, 60)}” doesn’t say its version, so it can’t count (${t.name} ${t.min} or newer)` }
  if (cmpVer(fv.version, verOf(t.min)) < 0) return { ok: false, ...base, why: `“${raw.slice(0, 60)}” is older than ${t.name} ${t.min} (trusted: ${TRUSTED_WORDS})` }
  return { ok: true, ...base, name: t.name }
}

// The reviewer's free-text model name is trusted? (The older call, kept: Evani.App's autoShare and the asset states.)
export const trustedReviewer = (model: unknown): boolean => trustedModelOf(model).ok

// Two names for the same model? Different families, or two written versions that differ in major.minor, are not. A name
// with no known family, or no version written, can't be told apart: it counts as agreeing (null).
export function modelsDisagree(a: unknown, b: unknown): boolean {
  const x = modelFamilyVersion(a)
  const y = modelFamilyVersion(b)
  if (!x || !y) return false
  if (x.family !== y.family) return true
  if (!x.version.length || !y.version.length) return false
  return (x.version[0] ?? 0) !== (y.version[0] ?? 0) || (x.version[1] ?? 0) !== (y.version[1] ?? 0)
}

// ---- The trust record a send carries (v 2: Evani.Dev's tab 1.5.89; its .evani/tmp/trusted-models/server-side-v2.md and
// docs/EVANI_COMMONS_SUBMIT.md). v 1 (tab 1.5.88) named no reference prompt, so it is no longer taken. ----

export const TRUST_FIELDS = ['v', 'certified', 'rule', 'policy', 'reviewer_model', 'reviewer_provider', 'reviewer_model_source', 'reviewer_thread', 'author_model', 'author_provider', 'author_trusted', 'author_thread', 'prompt_id', 'prompt_version', 'prompt_sha256', 'reference_sha256', 'reference_locked', 'approval', 'round'] as const
export interface TrustBlock {
  v: 2
  certified: boolean
  rule: 'reviewer-trusted' // only the reviewer must be trusted
  policy: string // "trusted-models/<list version>"
  reviewer_model: string // the tab's own record of the reviewer helper's model: the one that must be on TRUSTED_MODELS
  reviewer_provider: string
  reviewer_model_source: 'tab' | 'reviewer-thread' | 'package' | '' // tab: recorded when the review was accepted; package: Evani.Dev's checker read it from the package (the submit tool)
  reviewer_thread: string // the reviewer helper's agent id (Evani.App confirms its model from its own session record)
  author_model: string // information only: any model may make a round ("unknown" included)
  author_provider: string
  author_trusted: boolean // information only: whether the author's model happens to be on the list
  author_thread: string
  prompt_id: string // the item's certified reference prompt (commonsPromptId: "<asset>@<style>/prompt")
  prompt_version: number // its version (1 up; moved only by the owner)
  prompt_sha256: string // SHA-256 (hex) of that prompt's text as UTF-8, exactly as Evani.app stores it
  reference_sha256: string // the item's locked reference the round was scored against (64 hex)
  reference_locked: true // always: a round with no locked reference isn't certified
  approval: 'owner' // always: nothing approves it but the owner
  round?: number
}

const SHA_RE = /^[0-9a-f]{64}$/
const PROMPT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9._-]{0,63}\/prompt$/
const TEXT_RE = /^[\x20-\x7e]{0,120}$/
const THREAD_RE = /^[A-Za-z0-9._:@-]{0,100}$/

// An item's certified reference prompt id: its asset@style and "/prompt" (one prompt per item; its version says which).
export const commonsPromptId = (itemId: string): string => `${itemId}/prompt`
// The certified reference prompt an item holds now (the server's item record; the item card gives the same three).
export interface CertifiedPrompt {
  id: string
  version: number
  sha256: string
}

// The first version of an item Evani.app holds nothing of (REPO-09; the owner's card, 2026-11-22: "Yes, send them for my
// approval (but it should have been sent automatically anyway)"): the item has no certified prompt or locked reference yet,
// so its best trusted round is sent with its OWN reference picture and prompt, and those become the new item's (version 1)
// when the first send creates it. Only an item with no record on Evani.app at all qualifies; nothing about an existing item
// changes. Its trust record names this prompt: the item's prompt id, version 1, and the SHA-256 of the words the package
// carries (trimmed, as the server stores them). `promptSha256`: that hash, worked out by the caller.
export const firstVersionPrompt = (itemId: string, promptSha256: string): CertifiedPrompt => ({ id: commonsPromptId(itemId), version: 1, sha256: promptSha256.toLowerCase() })
// The send's prompt and picture for a first version, before its package is read (the server's start): the prompt id and
// version 1 only (the words' hash and the picture are checked against the package when it arrives). null: fine so far.
export function firstPromptProblem(t: TrustBlock, itemId: string): string | null {
  const id = commonsPromptId(itemId)
  if (t.prompt_id !== id) return ownVersion(`it names the reference prompt “${t.prompt_id.slice(0, 80)}”, but a first version of this item names its own (“${id}”)`)
  if (t.prompt_version !== 1) return ownVersion(`it names version ${t.prompt_version} of a reference prompt Evani.app doesn’t hold yet; the first version of an item is version 1`)
  return null
}
// The maker of a first version. Until 2 Dec 2026 it had to be on TRUSTED_MODELS (the owner's cards, 2026-11-22). Now (the
// owner's his card of 2 Dec 2026, "Should designs made by models outside the trusted list, like DeepSeek, be shareable on the website when a trusted model reviews them?": "Yes, a trusted reviewer is enough") any capable model may make it, as for a round of an item Evani.app already holds (REPO-29): the
// reviewer alone must be trusted (trustSendProblem). What stays: the record names the real maker. Its model must be written,
// Evani.App's own record of the author helper's session (`seenAuthor`: trust_seen.author, "family@major.minor") must be
// there and agree with it, and a maker of a family the list knows must name that family's provider. null: an honest record.
const OPENAI_FAMILIES = new Set(['sol', 'astra', 'terra', 'luna'])
export function firstMakerProblem(t: TrustBlock, seenAuthor: string | undefined): string | null {
  const said = modelFamilyVersion(t.author_model)
  if (!t.author_model) return ownVersion('its trust record doesn’t say which model made this first version')
  if (!said) return ownVersion(`its trust record names the maker as “${t.author_model.slice(0, 60)}”, which Evani.App can’t confirm from its own records`)
  const provider = OPENAI_FAMILIES.has(said.family) ? 'openai' : 'anthropic'
  if (t.author_provider !== provider) return ownVersion(`its record says the model that made it (${t.author_model.slice(0, 60)}) is from “${t.author_provider.slice(0, 30) || 'no provider'}”, but it is ${provider === 'anthropic' ? 'Anthropic' : 'OpenAI'}’s`)
  if (!seenAuthor) return ownVersion('Evani.App didn’t confirm the model that made this first version from its own record of the author helper')
  const seen = modelFamilyVersion(seenAuthor)
  if (!seen || seen.family !== said.family || modelsDisagree(seenAuthor, t.author_model)) return ownVersion(`Evani.App’s own record says this first version was made by ${seenAuthor.slice(0, 60)}, but its trust record says ${t.author_model.slice(0, 60)}`)
  return null
}

// The trust record as sent, checked for its shape only. null: none was sent. A string: why it can't be read (never
// guessed: an unknown field, a wrong type or an approval other than the owner's refuses it).
export function readTrustBlock(raw: unknown): TrustBlock | null | string {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'The send’s trust record can’t be read.'
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) if (!(TRUST_FIELDS as readonly string[]).includes(k)) return `The send’s trust record has a field it can’t have (“${k.slice(0, 40)}”).`
  if (o.v !== 2) return o.v === 1 ? 'The send’s trust record is the older kind (v 1), which names no certified reference prompt; update the Evani.commons tab' : 'The send’s trust record is of a version this server doesn’t read (v 2).'
  if (typeof o.certified !== 'boolean') return 'The send’s trust record doesn’t say whether it is certified.'
  if (o.rule !== undefined && o.rule !== 'reviewer-trusted') return 'The send’s trust record names a rule this server doesn’t take (reviewer-trusted).'
  if (typeof o.policy !== 'string' || !/^trusted-models\/\d{1,3}$/.test(o.policy)) return 'The send’s trust record doesn’t name its trusted-model list (trusted-models/<n>).'
  for (const k of ['reviewer_model', 'reviewer_provider'] as const) if (typeof o[k] !== 'string' || !TEXT_RE.test(o[k] as string)) return `The send’s trust record’s ${k.replace('_', ' ')} can’t be read.`
  for (const k of ['author_model', 'author_provider'] as const) if (o[k] !== undefined && (typeof o[k] !== 'string' || !TEXT_RE.test(o[k] as string))) return `The send’s trust record’s ${k.replace('_', ' ')} can’t be read.`
  for (const k of ['reviewer_thread', 'author_thread'] as const) if (o[k] !== undefined && (typeof o[k] !== 'string' || !THREAD_RE.test(o[k] as string))) return `The send’s trust record’s ${k.replace('_', ' ')} can’t be read.`
  if (o.author_trusted !== undefined && typeof o.author_trusted !== 'boolean') return 'The send’s trust record’s author trusted can’t be read.'
  const src = o.reviewer_model_source ?? ''
  if (src !== 'tab' && src !== 'reviewer-thread' && src !== 'package' && src !== '') return 'The send’s trust record says its reviewer’s model came from somewhere it can’t (tab, reviewer-thread or package).'
  if (o.prompt_id === undefined || o.prompt_version === undefined || o.prompt_sha256 === undefined) return 'The send’s trust record doesn’t name the certified reference prompt it was scored with (prompt_id, prompt_version and prompt_sha256).'
  if (typeof o.prompt_id !== 'string' || !PROMPT_ID_RE.test(o.prompt_id)) return 'The send’s trust record’s reference prompt id can’t be read.'
  if (typeof o.prompt_version !== 'number' || !Number.isInteger(o.prompt_version) || o.prompt_version < 1 || o.prompt_version > 1_000_000) return 'The send’s trust record’s reference prompt version can’t be read (a whole number from 1).'
  if (typeof o.prompt_sha256 !== 'string' || !SHA_RE.test(o.prompt_sha256.toLowerCase())) return 'The send’s trust record’s reference prompt hash can’t be read (64 hex digits).'
  const ref = typeof o.reference_sha256 === 'string' ? o.reference_sha256.toLowerCase() : null
  if (!ref) return 'The send’s trust record doesn’t name the locked reference picture it was scored against (reference_sha256).'
  if (!SHA_RE.test(ref)) return 'The send’s trust record’s reference picture hash can’t be read.'
  if (typeof o.reference_locked !== 'boolean') return 'The send’s trust record doesn’t say whether it was scored against the locked reference.'
  if (o.approval !== 'owner') return 'The send’s trust record asks to be approved some other way; only the owner approves a version, on the website.'
  if (o.round !== undefined && (typeof o.round !== 'number' || !Number.isInteger(o.round) || o.round < 0 || o.round > 1_000_000)) return 'The send’s trust record’s round can’t be read.'
  if (!o.reference_locked) return 'The send’s trust record says it wasn’t scored against a locked reference picture; a round is certified only against the item’s locked one'
  return {
    v: 2,
    certified: o.certified,
    rule: 'reviewer-trusted',
    policy: o.policy,
    reviewer_model: (o.reviewer_model as string).trim(),
    reviewer_provider: (o.reviewer_provider as string).trim(),
    reviewer_model_source: src,
    reviewer_thread: typeof o.reviewer_thread === 'string' ? o.reviewer_thread : '',
    author_model: typeof o.author_model === 'string' ? o.author_model.trim() : '',
    author_provider: typeof o.author_provider === 'string' ? o.author_provider.trim() : '',
    author_trusted: o.author_trusted === true,
    author_thread: typeof o.author_thread === 'string' ? o.author_thread : '',
    prompt_id: o.prompt_id,
    prompt_version: o.prompt_version,
    prompt_sha256: o.prompt_sha256.toLowerCase(),
    reference_sha256: ref,
    reference_locked: true,
    approval: 'owner',
    ...(typeof o.round === 'number' ? { round: o.round } : {})
  }
}

// Every refusal starts with these words, so the tab, the app and the owner see at once that it is an own version.
export const NOT_CERTIFIED_LEAD = 'Not certified, so it is an own version'
const ownVersion = (why: string) => `${NOT_CERTIFIED_LEAD}: ${why}. Evani.app takes a version of a catalogue item only when a trusted model (${TRUSTED_WORDS}) scored it against the item’s locked reference and its certified reference prompt; this one stays in your project as your own version.`

// What the send itself says (before its package is read): a trust record, certified, scored by a trusted model from the
// provider it names (the maker's model only recorded: "It doesn't matter who builds the model"), naming its reference
// prompt and locked reference, and waiting for the owner. null: fine so far. Otherwise the plain reason it is refused.
export function trustSendProblem(t: TrustBlock | null | string): string | null {
  if (typeof t === 'string') return ownVersion(t.replace(/[.\s]+$/, '').replace(/^The send’s/, 'its'))
  if (!t) return ownVersion('this send has no trust record (who made it, who scored it, against which reference and prompt)')
  if (!t.certified) return ownVersion('its trust record says it isn’t certified')
  const m = trustedModelOf(t.reviewer_model)
  if (!m.ok) return ownVersion(`the model that scored it, ${m.why.replace(/^no model was recorded$/, 'isn’t recorded')}`)
  if (t.reviewer_provider !== m.provider) return ownVersion(`its record says the model that scored it (${t.reviewer_model.slice(0, 60)}) is from “${t.reviewer_provider.slice(0, 30) || 'no provider'}”, but ${m.name} is ${m.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'}’s`)
  return null
}

// The send's certified reference prompt and locked reference against the item's own (`held`: the prompt the item holds
// now; null: the item has none, so nothing can be certified for it, a new Community item included; `locked`: the item's
// locked reference SHA-256). Only the owner moves a prompt's version, so a send naming any other prompt, version or text
// is refused. null: it names the item's own.
export function trustPromptProblem(t: TrustBlock, x: { held: CertifiedPrompt | null; locked: string | null }): string | null {
  if (!x.held || !x.locked) return ownVersion('this item has no certified reference prompt and locked reference picture on Evani.app yet, so nothing can be certified for it')
  const want = x.held
  if (t.prompt_id !== want.id) return ownVersion(`it names the reference prompt “${t.prompt_id.slice(0, 80)}”, but this item’s certified prompt is “${want.id}”`)
  if (t.prompt_version < want.version) return ownVersion(`it was scored against an older certified prompt (version ${t.prompt_version}; the certified one is now version ${want.version})`)
  if (t.prompt_version !== want.version) return ownVersion(`it names version ${t.prompt_version} of the item’s reference prompt, which the owner never certified (the certified one is version ${want.version}; only the owner changes it)`)
  if (t.prompt_sha256 !== want.sha256) return ownVersion(`its reference prompt’s words aren’t the certified version ${want.version}’s (another hash)`)
  if (t.reference_sha256 !== x.locked) return ownVersion('it was scored against another reference picture than the item’s locked one')
  return null
}

// What the package must agree with: the item's locked reference (the round was scored against it), its round, and its own
// score and the models it names. `locked`: the item's locked reference SHA-256 (for a new Community item, its
// reference-original.png's). null: certified.
export function trustPackageProblem(t: TrustBlock, x: { locked: string; manifest: { reference: { sha256: string; prompt_id?: unknown; prompt_version?: unknown; prompt_sha256?: unknown }; version: { round?: number | null }; score: { value: number; reviewer_model?: string; author_model?: string; independent?: boolean } | null } }): string | null {
  const m = x.manifest
  if (t.reference_sha256 !== x.locked) return ownVersion('it was scored against another reference picture than the item’s locked one')
  if (m.reference.sha256 !== x.locked) return ownVersion('its package was made against another reference picture than the item’s locked one')
  const r = m.reference
  if ((r.prompt_id != null && r.prompt_id !== t.prompt_id) || (r.prompt_version != null && r.prompt_version !== t.prompt_version) || (typeof r.prompt_sha256 === 'string' && r.prompt_sha256.toLowerCase() !== t.prompt_sha256)) return ownVersion('its package names another reference prompt than its trust record')
  if (t.round !== undefined && m.version.round != null && t.round !== m.version.round) return ownVersion(`its trust record is for round ${t.round}, but the package is round ${m.version.round}`)
  if (!m.score || typeof m.score.value !== 'number') return ownVersion('its package carries no score, so there is nothing for the owner to judge it by')
  if (m.score.independent === false) return ownVersion('its score is the author’s own; a certified round is scored by an independent reviewer')
  if (m.score.reviewer_model && modelsDisagree(m.score.reviewer_model, t.reviewer_model)) return ownVersion(`its package says it was scored by ${m.score.reviewer_model.slice(0, 60)}, but its trust record says ${t.reviewer_model.slice(0, 60)}`)
  if (m.score.author_model && modelsDisagree(m.score.author_model, t.author_model)) return ownVersion(`its package says it was made by ${m.score.author_model.slice(0, 60)}, but its trust record says ${t.author_model.slice(0, 60)}`)
  return null
}

// What the owner's page and the views show of a certified version: made by, scored by, the reference it matched.
export interface TrustRecord {
  policy: string
  author_model: string
  author_provider: string
  reviewer_model: string
  reviewer_provider: string
  reviewer_model_source: TrustBlock['reviewer_model_source']
  reference_sha256: string // the item's locked reference it matched
  reference_locked: boolean
  prompt_id?: string // the certified reference prompt it was scored with (absent: a send from before the prompt rule)
  prompt_version?: number
  prompt_sha256?: string
  reviewer_thread?: string // the reviewer helper's agent id, as the tab recorded it
  author_trusted?: boolean
  // What Evani.App itself read from the helpers' own sessions before sending (absent: an app that didn't look).
  seen?: { author?: string; reviewer?: string; why?: string[] }
}

// Evani.App's own look at the helpers that made and scored the round (commonsAttestCore.ts observe): the identities their
// sessions ran (family@major.minor), and why one couldn't be read. Sent beside the trust record; shown to the owner.
export function readTrustSeen(raw: unknown): TrustRecord['seen'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const id = (v: unknown) => (typeof v === 'string' && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(v) ? v : undefined)
  const why = Array.isArray(o.why) ? o.why.filter((w): w is string => typeof w === 'string').map((w) => w.replace(/[^\x20-\x7e’“”–]/g, '').slice(0, 200)).slice(0, 4) : []
  const out = { ...(id(o.author) ? { author: id(o.author) } : {}), ...(id(o.reviewer) ? { reviewer: id(o.reviewer) } : {}), ...(why.length ? { why } : {}) }
  return Object.keys(out).length ? out : undefined
}

// ---- Trust record v 3: the round's own receipt (the clean rebuild's step W-4) ----
// A send that names its round carries the round record (protocol/commonsRecords.ts), which is the receipt it was scored
// with: who built it and who scored it are Evani.App's own reading of the helpers' sessions ("family@major.minor",
// `attested`), never a typed name. Whether it is trusted and better is the one quality bar's answer
// (protocol/commonsQuality.ts), asked by the server with its own lock and its own live version. What follows only puts
// the receipt into the shape the rest of the server already reads, and ties the package to it.

// A refusal in the words every "own version" refusal uses (the server's own reasons for a hand-in).
export const notCertified = (why: string): string => ownVersion(why)

// The parts of a round record read here (structural, so this file keeps no import).
export interface ReceiptParts {
  n: number
  build: { picture_sha256: string; views_sha256: readonly string[]; author: { seat: string; model: string; provider: string; attested: boolean } } | null
  review: { total?: number; stars?: number; cats?: Record<string, number>; against: { reference_sha256: string; prompt_id: string; prompt_version: number }; reviewer: { seat: string; model: string; provider: string; attested: boolean } } | null
}

// The receipt as the trust block the server's later steps read (the owner's page, the views, the package check).
// `promptSha256`: the hash of the certified prompt's words, the item's own ("" for a first version until its package is
// read: the prompt it brings becomes the item's version 1).
export function trustBlockOfReceipt(r: ReceiptParts, promptSha256: string): { trust: TrustBlock; seen: TrustRecord['seen'] } | null {
  if (!r.build || !r.review) return null
  const a = r.build.author
  const w = r.review.reviewer
  const seen = { ...(a.attested && a.model ? { author: a.model } : {}), ...(w.attested && w.model ? { reviewer: w.model } : {}) }
  return {
    trust: {
      v: 2,
      certified: true,
      rule: 'reviewer-trusted',
      policy: `trusted-models/${TRUSTED_MODELS.version}`,
      reviewer_model: w.model,
      reviewer_provider: w.provider,
      reviewer_model_source: 'reviewer-thread',
      reviewer_thread: w.seat,
      author_model: a.model,
      author_provider: a.provider,
      author_trusted: a.attested && trustedModelOf(a.model).ok,
      author_thread: a.seat,
      prompt_id: r.review.against.prompt_id,
      prompt_version: r.review.against.prompt_version,
      prompt_sha256: promptSha256.toLowerCase(),
      reference_sha256: r.review.against.reference_sha256.toLowerCase(),
      reference_locked: true,
      approval: 'owner',
      round: r.n
    },
    seen: Object.keys(seen).length ? seen : undefined
  }
}

// The package against the receipt it was handed in with: the same stars, the same five category scores and total, and
// the very pictures that were built and scored. A package's pictures name the author's own file by its hash
// (`source_sha256`); when the package's JPEG is those very bytes (`as_sent`) the server hashes it itself (`fileSha256`:
// the SHA-256 of a file of the package, null when it has none). The reviewer's and the author's models and the round's
// number are trustPackageProblem's. null: the package is of the round the receipt says.
export function receiptPackageProblem(r: ReceiptParts, m: { score: { value: number; categories?: unknown } | null; pictures?: readonly unknown[] }, fileSha256: (file: string) => string | null): string | null {
  if (!r.build || !r.review) return ownVersion('its receipt has no build and review')
  const stars = typeof r.review.stars === 'number' ? r.review.stars : typeof r.review.total === 'number' ? Math.round(r.review.total / 10) / 2 : null
  if (!m.score || stars === null || m.score.value !== stars) return ownVersion(`its package says ${m.score ? m.score.value : 'no'} stars, but the round’s receipt says ${stars ?? 'none'}: the package isn’t of the review it was handed in with`)
  const cats = r.review.cats
  const c = m.score.categories
  const said = c && typeof c === 'object' && !Array.isArray(c) ? (c as { scores?: unknown; total?: unknown }) : null
  if (cats || said) {
    const scores = said && said.scores && typeof said.scores === 'object' ? (said.scores as Record<string, unknown>) : null
    const names = cats ? Object.keys(cats) : []
    if (!cats || !scores || Object.keys(scores).length !== names.length || names.some((k) => scores[k] !== cats[k])) return ownVersion('its package’s category scores aren’t the ones in the round’s receipt')
    if (typeof r.review.total === 'number' && (typeof said!.total !== 'number' || Math.abs(said!.total - r.review.total) > 0.1)) return ownVersion(`its package’s total (${typeof said!.total === 'number' ? said!.total : 'none'}) isn’t the round’s receipt’s (${r.review.total})`)
  }
  const pics = (m.pictures ?? []).filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && (p as { round?: unknown }).round === r.n)
  const want = [r.build.picture_sha256, ...r.build.views_sha256].map((s) => s.toLowerCase())
  if (pics.length !== want.length) return ownVersion(`its package holds ${pics.length} picture(s) of round ${r.n}, but the round was built with ${want.length} (its picture and ${want.length - 1} more view(s))`)
  for (let view = 0; view < want.length; view++) {
    const what = view === 0 ? 'picture' : `view ${view}`
    const p = pics.find((x) => (x.view ?? 0) === view)
    const source = p && typeof p.source_sha256 === 'string' ? p.source_sha256.toLowerCase() : null
    if (!p || !source) return ownVersion(`its package doesn’t say which of the author’s own files its ${what} was made from, so the score can’t be tied to it`)
    if (source !== want[view]) return ownVersion(`its package’s ${what} isn’t the one that was built and scored (another picture hash than the round’s receipt)`)
    if (p.as_sent === true && (typeof p.file !== 'string' || fileSha256(p.file) !== source)) return ownVersion(`its package says its ${what} is the author’s own file, but the picture in it is another one`)
  }
  return null
}
