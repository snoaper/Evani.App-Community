// The spending gate for paid Evani models (Evani Cloud media generators and language models).
// No Electron imports: tests/modelUseGate.test.mjs runs it in Node; modelUse.ts wires it into the app.
//
//   request    an agent asks (request_model_use): a purpose and 2 to 4 options, each a model from the
//              Evani model list with the agent's own credit estimate, its quality impact and an
//              attempts note. The user gets a card with the options, the estimates and their balance.
//   answered   only the user's own click on that card counts. Approve option N makes ONE grant, bound
//              to the project, the agent that asked and that option's model. No, any automatic or
//              EVANI AI answer, or anything an agent sends makes no grant.
//   precheck   before the click is taken: Approve is refused while the balance is unknown or below the
//              estimate (the card offers Buy credits), so the card stays open for a later Approve.
//   takeGrant  the one place a paid call asks: no ready grant for this project, agent and model is an
//              "approval required" error naming request_model_use; a grant is used up by the call.
//   restore    the server refused the call before anything ran: the grant is ready again.
//   spend      the real cost is recorded against the grant; above the estimate the job carries on and
//              the user gets a heads-up with the real figure (once).
//   threadEnded / 12 hours: unused grants of that thread expire and its open cards close.
// Grants live in memory only: a restart closes every request and grant (it fails closed).

import type { RaiseInput } from './askUserCore'
import type { AskRequest } from '../shared/askUser'
import { byOwnerOrCeo } from '../shared/ceoMode'
import { estimateMediaCredits, mediaCapability } from '../shared/cloudMediaCapabilities'
import { outputOf, preferredFirst, resolvePreferred, type CloudMediaPreferred } from '../shared/cloudMediaPreference'
import type { MediaInputKind } from '../shared/cloudMediaCapabilities'
import { MODEL_USE_DENY, creditText, modelUseApproveBlock, modelUseButtons, type ModelUseCard, type ModelUseOptionView, type ModelUseSettings } from '../shared/modelUse'

export const REQUEST_MODEL_USE_TOOL_NAME = 'request_model_use'
export const MODEL_USE_CATALOG_TOOL_NAME = 'model_use_catalog'
export const MODEL_USE_TOOL_FULL_NAMES = [REQUEST_MODEL_USE_TOOL_NAME, MODEL_USE_CATALOG_TOOL_NAME].map((n) => `mcp__vibedeck__${n}`)

export const MAX_MODEL_USE_OPTIONS = 4 // plus the No: ask_user's five buttons
export const GRANT_TTL_MS = 12 * 60 * 60_000
const MAX_OPEN_PER_AGENT = 2

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

// One model as the Evani model list has it, with the user's own setting for it (Models: Auto, Manual, Off).
export interface CatalogModel {
  id: string
  label: string
  role: 'worker' | 'generator' | 'processor'
  state: string // 'ready' when it can run
  active: boolean
  mode: 'auto' | 'manual' | 'off'
  price?: string // the list price, in plain words
  capabilities?: readonly string[] // what it makes (image, video, audio...), when the list says
}

export interface ModelUseDeps {
  models(): Promise<CatalogModel[]>
  balance(): Promise<number | null> // available Evani credits; null when it can't be read
  // The owner's optional daily limit on Evani credits (dailyCreditLimits.ts): its plain notice while reached and switched
  // on, else undefined. Optional: no limit. A refusal for it keeps the grant (nothing was sent).
  dailyLimitStop?(): string | undefined
  raise(item: RaiseInput): boolean
  close(key: string, why: string): void
  // A heads-up for the user (the real cost was higher than the estimate).
  notify(projectId: string, agentId: string, key: string, title: string, body: string): void
  // A decision that came after the agent stopped waiting: sent to it as a message.
  tell(projectId: string, agentId: string, text: string): void
  threadTitle(projectId: string, agentId: string): string
  away(): boolean
  waitMs(): number
  // The user's preferred Evani Cloud model per image, video and audio (Settings). Optional: none set. It only
  // orders the options and marks one recommended; it never approves anything.
  preferred?(): CloudMediaPreferred
  // Stage 6 T4 (ownerGrants.ts): the owner's own typed message named one of these models ("use DeepSeek Flash on Evani
  // Cloud for this"): that option's place and the line to say, or null. Only the owner-message intake makes these.
  ownerWord?(projectId: string, agentId: string, options: readonly { modelId: string; label: string; estimateCredits: number }[]): { option: number; line: string } | null
  later(ms: number, fn: () => void): () => void
  newId(): string
  now(): number
}

// Optional: Evani.App's own estimate for an option (e.g. from the inputs a model takes). Shown next to the
// agent's, and the balance check uses the larger. Unset: the agent's estimate alone.
export type ModelUseEstimator = (modelId: string, option: Readonly<ModelUseOptionView>) => number | undefined

type Outcome = { kind: 'approved'; option: number; grant: Grant } | { kind: 'denied'; byUser: boolean } | { kind: 'waiting' } | { kind: 'closed'; why: string }

interface Card {
  key: string
  projectId: string
  agentId: string
  signature: string
  card: ModelUseCard
  waiters: { finish(o: Outcome): void }[]
}

export interface Grant {
  id: string
  projectId: string
  agentId: string
  modelId: string
  label: string
  kind: 'media' | 'language'
  estimate: number
  purpose: string
  createdAt: number
  state: 'ready' | 'used' | 'expired'
  usedAt?: number
  jobId?: string
  quoted?: number
  spent?: number
  overNoticed?: boolean
}

export class ModelUseRefusal extends Error {
  readonly code: 'approval-required' | 'low-balance' | 'model-off' | 'daily-limit'
  constructor(message: string, code: 'approval-required' | 'low-balance' | 'model-off' | 'daily-limit') {
    super(message)
    this.code = code
  }
}

const KEY_PREFIX = 'modeluse:'
const oneLine = (t: unknown) => String(t ?? '').replace(/`+/g, '').replace(/\s+/g, ' ').trim()
const clip = (t: string, max: number) => (t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`)
const stripEnd = (t: string) => t.replace(/[.!?…]+$/, '')
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export const approvalRequiredText = (modelId: string) =>
  `Approval required: there is no approved request for the Evani model "${modelId}" for you right now, so nothing was sent and no credits were used. ` +
  `Ask the user first with ${REQUEST_MODEL_USE_TOOL_NAME} (your purpose and at least two options with estimated credits), wait for their answer, then make this call again. ` +
  'Each approval covers one use; another call needs a new request.'

// The tool's arguments, checked. Unknown extra fields (an "approved" flag, a grant id...) are never read.
export interface ParsedRequest {
  purpose: string
  options: { modelId: string; estimate: number; quality: string; attempts: string; settings?: ModelUseSettings }[]
  recommended?: number
  userNamed?: string // the user's own words when they asked for a particular model or provider
  inputs: MediaInputKind[] // the kinds of files the request will attach (picture, video, audio)
  wait: boolean
}

// Only plain, bounded numbers and a short resolution word are kept; anything else is dropped.
function settingsOf(raw: unknown): ModelUseSettings | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const a = raw as Record<string, unknown>
  const num = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max ? v : undefined)
  const out: ModelUseSettings = {}
  const seconds = num(a.seconds, 600), width = num(a.width, 8192), height = num(a.height, 8192), ref = num(a.reference_video_seconds, 600)
  if (seconds !== undefined) out.seconds = seconds
  if (typeof a.resolution === 'string' && /^[a-z0-9*x_-]{1,20}$/i.test(a.resolution)) out.resolution = a.resolution
  if (width !== undefined) out.width = Math.round(width)
  if (height !== undefined) out.height = Math.round(height)
  if (ref !== undefined) out.reference_video_seconds = ref
  return Object.keys(out).length ? out : undefined
}

export function parseModelUseRequest(raw: unknown): { ok: true; value: ParsedRequest } | { ok: false; error: string } {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const purpose = oneLine(a.purpose)
  if (!purpose) return { ok: false, error: 'Say what the paid model is for (purpose), in a plain sentence the user will read on the card.' }
  if (purpose.length > 300) return { ok: false, error: 'Keep the purpose under 300 characters.' }
  const list = Array.isArray(a.options) ? a.options : []
  if (list.length < 2) return { ok: false, error: 'Give at least two options (for example the model you prefer and a cheaper or quicker one), each with a model id, estimated credits, quality impact and an attempts note. No card was shown.' }
  if (list.length > MAX_MODEL_USE_OPTIONS) return { ok: false, error: `Give at most ${MAX_MODEL_USE_OPTIONS} options.` }
  const options: ParsedRequest['options'] = []
  for (const [i, o] of list.entries()) {
    const x = (o && typeof o === 'object' ? o : {}) as Record<string, unknown>
    const modelId = oneLine(x.model_id)
    const estimate = typeof x.estimated_credits === 'number' ? x.estimated_credits : Number.NaN
    const quality = oneLine(x.quality_impact)
    const attempts = oneLine(x.attempts_note)
    if (!modelId) return { ok: false, error: `Option ${i + 1} has no model_id. Use an id from ${MODEL_USE_CATALOG_TOOL_NAME}.` }
    if (!Number.isFinite(estimate) || estimate <= 0 || estimate > 1_000_000) return { ok: false, error: `Option ${i + 1} needs estimated_credits: your estimate as a number of credits above 0.` }
    if (!quality) return { ok: false, error: `Option ${i + 1} needs quality_impact: what this choice means for the result, in plain words.` }
    if (!attempts) return { ok: false, error: `Option ${i + 1} needs attempts_note: how many tries it may take (generation often needs more than one).` }
    const settings = settingsOf(x.settings)
    options.push({ modelId, estimate: Math.round(estimate * 100) / 100, quality: clip(quality, 200), attempts: clip(attempts, 200), ...(settings ? { settings } : {}) })
  }
  const rec = typeof a.recommended === 'number' && Number.isInteger(a.recommended) && a.recommended >= 1 && a.recommended <= options.length ? a.recommended - 1 : undefined
  const userNamed = oneLine(a.user_named_model)
  const inputs = (Array.isArray(a.inputs) ? a.inputs : []).filter((k): k is MediaInputKind => k === 'image' || k === 'video' || k === 'audio')
  return { ok: true, value: { purpose, options, ...(rec === undefined ? {} : { recommended: rec }), ...(userNamed ? { userNamed: clip(userNamed, 200) } : {}), inputs: [...new Set(inputs)], wait: a.wait === true } }
}

export const modelUseKey = (id: string) => `${KEY_PREFIX}${id}`
export const isModelUseKey = (key: string | undefined) => !!key?.startsWith(KEY_PREFIX)

export function createModelUse(d: ModelUseDeps) {
  const cards = new Map<string, Card>()
  const grants: Grant[] = []
  let estimator: ModelUseEstimator | undefined

  const appEstimate = (o: ModelUseOptionView): number | undefined => {
    try {
      const n = estimator?.(o.modelId, Object.freeze({ ...o }))
      return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined
    } catch {
      return undefined
    }
  }
  // The figure the balance must cover: the agent's estimate, or Evani.App's own when that is higher.
  const needed = (o: ModelUseOptionView) => Math.max(o.estimateCredits, appEstimate(o) ?? 0)

  function expireOld(): void {
    const now = d.now()
    for (const g of grants) if (g.state === 'ready' && now - g.createdAt > GRANT_TTL_MS) g.state = 'expired'
    // Keep the record small: spent and expired grants older than a day go.
    for (let i = grants.length - 1; i >= 0; i--) if (grants[i].state !== 'ready' && now - grants[i].createdAt > 2 * GRANT_TTL_MS) grants.splice(i, 1)
  }

  function finishCard(card: Card, o: Outcome): void {
    cards.delete(card.key)
    for (const w of card.waiters.splice(0)) w.finish(o)
  }

  function words(card: Card, o: Outcome): string {
    if (o.kind === 'approved') {
      const opt = card.card.options[o.option]
      const how = opt.kind === 'media' ? `cloud_media_start with model_id "${opt.modelId}"` : `run_worker_on_account with cloud_model "${opt.modelId}"`
      return (
        `The user approved option ${o.option + 1}: ${opt.label}, estimated at ${creditText(opt.estimateCredits)} credits. You may now make that one call (${how}). ` +
        'The approval covers one use only and ends with your thread; a second call, or a retry after it ran, needs a new request. ' +
        'Tell the user plainly if the result needs another attempt.'
      )
    }
    if (o.kind === 'denied')
      return (
        `${o.byUser ? 'The user said no' : 'No approval was given'} to using a paid Evani model for: ${card.card.purpose}. ` +
        "Don't use these models or find a way around it. Carry on without them, and say in your report what you couldn't do because of it."
      )
    if (o.kind === 'closed') return `The request was closed: ${o.why} No approval was given; don't make the paid call.`
    return (
      'No answer yet. The card stays open for the user. Carry on with any other work that doesn’t need the paid model. ' +
      `When you can do no more without it, call ${REQUEST_MODEL_USE_TOOL_NAME} again with the same options and wait=true to wait for the answer (a later answer is also sent to you as a message when it can be). ` +
      'Don’t make the paid call before it’s approved: it will be refused.'
    )
  }

  async function wait(card: Card, signal?: AbortSignal): Promise<Outcome> {
    return new Promise<Outcome>((resolve) => {
      let done = false
      let cancelTimer = () => {}
      let removeAbort = () => {}
      const waiter = {
        finish: (o: Outcome) => {
          if (done) return
          done = true
          cancelTimer()
          removeAbort()
          const i = card.waiters.indexOf(waiter)
          if (i >= 0) card.waiters.splice(i, 1)
          resolve(o)
        }
      }
      card.waiters.push(waiter)
      cancelTimer = d.later(d.waitMs(), () => waiter.finish({ kind: 'waiting' }))
      if (signal) {
        const onAbort = () => waiter.finish({ kind: 'waiting' })
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
    })
  }

  // The request tool call.
  async function request(projectId: string, agentId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const parsed = parseModelUseRequest(raw)
    if (!parsed.ok) return text(parsed.error, true)
    const req = parsed.value
    let models: CatalogModel[]
    try {
      models = await d.models()
    } catch (e) {
      return text(`The Evani model list can't be read right now (${(e as Error).message}). Carry on without a paid model for now.`, true)
    }
    const views: ModelUseOptionView[] = []
    for (const [i, o] of req.options.entries()) {
      const m = models.find((x) => x.id === o.modelId)
      if (!m || m.role === 'processor') {
        const known = models.filter((x) => x.role !== 'processor').map((x) => `"${x.id}"`).join(', ')
        return text(`Option ${i + 1}: there is no Evani model "${o.modelId}". Known models: ${known || 'none right now'}. No card was shown.`, true)
      }
      if (m.mode === 'off' || !m.active) return text(`Option ${i + 1}: ${m.label} is Off in the user's Models settings, so it can't be offered. Pick models that are on (${MODEL_USE_CATALOG_TOOL_NAME} shows each one's setting).`, true)
      if (m.state !== 'ready') return text(`Option ${i + 1}: ${m.label} isn't available right now. Pick another model.`, true)
      views.push({ modelId: m.id, label: clip(oneLine(m.label) || m.id, 80), kind: m.role === 'worker' ? 'language' : 'media', estimateCredits: o.estimate, quality: o.quality, attempts: o.attempts, ...(m.price ? { listPrice: m.price } : {}), ...(o.settings ? { settings: o.settings } : {}) })
    }
    // The user's preferred model for what is being made: first, and recommended. A preference never approves
    // anything, and the user naming another model or provider wins. Not usable any more (off, gone, can't take
    // the request's inputs): no preference, the agent's options stand.
    let recommended = req.recommended
    if (!req.userNamed && views.every((v) => v.kind === 'media')) {
      const outputs = new Set(views.map((v) => outputOf(models.find((m) => m.id === v.modelId)!)))
      const output = outputs.size === 1 ? [...outputs][0] : undefined
      const preferred = output ? resolvePreferred(output, d.preferred?.() ?? {}, models, req.inputs) : undefined
      if (output && preferred) {
        if (!views.some((v) => v.modelId === preferred.id))
          return text(
            `The user prefers ${preferred.label} (model_id "${preferred.id}") for ${output} generation. Include it as one of your options, with your own estimate, and call ${REQUEST_MODEL_USE_TOOL_NAME} again; it will be shown first and marked recommended. ` +
              `(Keep at most ${MAX_MODEL_USE_OPTIONS} options: swap one out if you are full.) If the user asked you for a different model or provider by name, say so in user_named_model (their words) and this check is skipped. No card was shown.`,
            true
          )
        views.splice(0, views.length, ...preferredFirst(views, preferred.id))
        recommended = 0
      }
    }
    // The owner's own message named one of these models (Stage 6 T4): approved as their click on it would be, with no
    // card; the balance must still cover its estimate (the same check as the card's Approve), else the card shows.
    const said = d.ownerWord?.(projectId, agentId, views)
    if (said && views[said.option]) {
      const opt = views[said.option]
      const balance = await d.balance().catch(() => null)
      if (!modelUseApproveBlock({ estimateCredits: needed(opt) }, balance)) {
        expireOld()
        grants.push({ id: d.newId(), projectId, agentId, modelId: opt.modelId, label: opt.label, kind: opt.kind, estimate: needed(opt), purpose: req.purpose, createdAt: d.now(), state: 'ready' })
        const how = opt.kind === 'media' ? `cloud_media_start with model_id "${opt.modelId}"` : `run_worker_on_account with cloud_model "${opt.modelId}"`
        return text(
          `${said.line} The owner's own message asked for ${opt.label} (estimated at ${creditText(opt.estimateCredits)} credits), so no card was shown. You may now make that one call (${how}). ` +
            'The approval covers one use only and ends with your thread; a second call, or a retry after it ran, needs a new request.'
        )
      }
    }
    const signature = JSON.stringify([projectId, agentId, views.map((v) => [v.modelId, v.estimateCredits, v.settings ?? null])])
    let card = [...cards.values()].find((c) => c.signature === signature)
    if (!card) {
      if ([...cards.values()].filter((c) => c.projectId === projectId && c.agentId === agentId).length >= MAX_OPEN_PER_AGENT)
        return text(`You already have ${MAX_OPEN_PER_AGENT} model-use requests waiting for the user. Wait for those (call again with the same options and wait=true) before asking for more.`, true)
      const balance = await d.balance().catch(() => null)
      const thread = d.threadTitle(projectId, agentId)
      const view: ModelUseCard = { purpose: req.purpose, task: thread, options: views, balance, ...(recommended === undefined ? {} : { recommended }) }
      for (const o of views) {
        const own = appEstimate(o)
        if (own !== undefined && Math.abs(own - o.estimateCredits) >= 0.01) o.listPrice = `${o.listPrice ? `${o.listPrice}; ` : ''}Evani.App estimates about ${creditText(own)} credits`
      }
      const key = modelUseKey(d.newId())
      if (!d.raise(modelUseItem({ key, projectId, agentId, thread, card: view }))) return text("Evani.App couldn't show the card right now. Carry on without a paid model and say so in your report.", true)
      card = { key, projectId, agentId, signature, card: view, waiters: [] }
      cards.set(key, card)
    }
    if (!req.wait || d.away()) return text(`Your request is on the user's card. ${words(card, { kind: 'waiting' })}`)
    return text(words(card, await wait(card, signal)))
  }

  // The user's answer on the card. `option`: the place of the button picked (the last one is the No).
  // `byUser`: the user's own click; anything else never makes a grant. False: not one of these cards.
  function answered(key: string | undefined, option: number | null, byUser: boolean): boolean {
    if (!isModelUseKey(key)) return false
    const card = cards.get(key!)
    if (!card) return true // closed already (the thread ended, or Evani.App restarted): nothing to grant
    const n = card.card.options.length
    let o: Outcome
    if (byUser && option !== null && Number.isInteger(option) && option >= 0 && option < n) {
      const opt = card.card.options[option]
      expireOld()
      const grant: Grant = { id: d.newId(), projectId: card.projectId, agentId: card.agentId, modelId: opt.modelId, label: opt.label, kind: opt.kind, estimate: needed(opt), purpose: card.card.purpose, createdAt: d.now(), state: 'ready' }
      grants.push(grant)
      o = { kind: 'approved', option, grant }
    } else o = { kind: 'denied', byUser: byUser && option === n }
    const waiting = card.waiters.length > 0
    finishCard(card, o)
    if (!waiting) d.tell(card.projectId, card.agentId, words(card, o))
    return true
  }

  // Before an Approve click is taken: the balance must cover that option's estimate.
  async function precheck(key: string | undefined, option: number | undefined): Promise<string | null> {
    const card = key ? cards.get(key) : undefined
    if (!card) return isModelUseKey(key) ? 'This request is no longer open.' : null
    if (typeof option !== 'number' || option >= card.card.options.length) return null // the No is always allowed
    const opt = card.card.options[option]
    const balance = await d.balance().catch(() => null)
    return modelUseApproveBlock({ estimateCredits: needed(opt) }, balance)
  }

  // The paid call: use up this agent's grant for this model, or refuse.
  async function takeGrant(projectId: string, agentId: string, modelId: string): Promise<Grant> {
    expireOld()
    const ready = () => grants.find((g) => g.state === 'ready' && g.projectId === projectId && g.agentId === agentId && g.modelId === modelId)
    const first = ready()
    if (!first) throw new ModelUseRefusal(approvalRequiredText(modelId), 'approval-required')
    const balance = await d.balance().catch(() => null)
    const g = ready() // looked up again: another call may have used it meanwhile
    if (!g) throw new ModelUseRefusal(approvalRequiredText(modelId), 'approval-required')
    const daily = d.dailyLimitStop?.()
    if (daily) throw new ModelUseRefusal(`${daily} Nothing was sent; the approval is kept.`, 'daily-limit')
    if (typeof balance !== 'number' || balance < g.estimate)
      throw new ModelUseRefusal(
        typeof balance === 'number'
          ? `Not enough Evani credits: ${creditText(balance)} available, and this use was estimated at ${creditText(g.estimate)}. Nothing was sent. The approval is kept: ask the user to buy credits, then call again.`
          : 'The Evani credit balance can’t be read right now, so nothing was sent. The approval is kept; try again shortly.',
        'low-balance'
      )
    g.state = 'used'
    g.usedAt = d.now()
    return g
  }

  // A look without using it (a worker start checks early, and uses it up just before it starts).
  function hasGrant(projectId: string, agentId: string, modelId: string): boolean {
    expireOld()
    return grants.some((g) => g.state === 'ready' && g.projectId === projectId && g.agentId === agentId && g.modelId === modelId)
  }

  // The call was refused before anything ran (nothing charged): the grant is ready again.
  function restore(grantId: string): void {
    const g = grants.find((x) => x.id === grantId)
    if (g && g.state === 'used' && !g.jobId) {
      g.state = d.now() - g.createdAt > GRANT_TTL_MS ? 'expired' : 'ready'
      delete g.usedAt
    }
  }

  function overNotice(g: Grant, amount: number, what: 'quoted' | 'cost'): void {
    if (g.overNoticed || amount <= g.estimate + 1e-9) return
    g.overNoticed = true
    const verb = what === 'quoted' ? 'is quoted at' : 'cost'
    d.notify(
      g.projectId,
      g.agentId,
      `modeluse-spend:${g.id}`,
      `${g.label} ${verb} more than its estimate`,
      `${g.label} for "${stripEnd(clip(g.purpose, 160))}" ${verb} ${creditText(amount)} credits; the estimate was ${creditText(g.estimate)}. The job carried on, as estimates aren't exact.`
    )
  }

  // The job the grant paid for, and its quoted price (a quote above the estimate: a heads-up, the job goes on).
  function bindJob(grantId: string, jobId: string, quoted?: number): void {
    const g = grants.find((x) => x.id === grantId)
    if (!g) return
    g.jobId = jobId
    if (typeof quoted === 'number' && Number.isFinite(quoted)) {
      g.quoted = quoted
      overNotice(g, quoted, 'quoted')
    }
  }

  // The real cost, once known (by grant id or by the job it paid for). No figure: the fixed price quoted.
  function recordSpend(idOrJob: string, charged?: number): Grant | undefined {
    const g = grants.find((x) => x.id === idOrJob || (!!x.jobId && x.jobId === idOrJob))
    const credits = charged ?? g?.quoted
    if (!g || g.spent !== undefined || typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0) return undefined
    g.spent = credits
    overNotice(g, credits, 'cost')
    return g
  }

  // The thread ended: its unused grants expire and its open requests close.
  function threadEnded(projectId: string, agentId: string): void {
    for (const g of grants) if (g.state === 'ready' && g.projectId === projectId && g.agentId === agentId) g.state = 'expired'
    for (const card of [...cards.values()]) {
      if (card.projectId !== projectId || card.agentId !== agentId) continue
      finishCard(card, { kind: 'closed', why: 'your thread ended.' }) // first: closing the card answers nothing
      d.close(card.key, 'The thread that asked has ended, so nothing was approved.')
    }
  }

  // Work paused or stopped: waiting calls return now ("no answer yet"); the cards stay open.
  function release(projectIds?: string[], agentId?: string): number {
    let n = 0
    for (const card of cards.values()) {
      if (projectIds && !projectIds.includes(card.projectId)) continue
      if (agentId && card.agentId !== agentId) continue
      for (const w of [...card.waiters]) {
        w.finish({ kind: 'waiting' })
        n++
      }
    }
    return n
  }

  // For the catalog tool: this agent's open requests and ready grants.
  function mine(projectId: string, agentId: string): { open: ModelUseCard[]; ready: Pick<Grant, 'modelId' | 'label' | 'estimate'>[] } {
    expireOld()
    return {
      open: [...cards.values()].filter((c) => c.projectId === projectId && c.agentId === agentId).map((c) => c.card),
      ready: grants.filter((g) => g.state === 'ready' && g.projectId === projectId && g.agentId === agentId).map((g) => ({ modelId: g.modelId, label: g.label, estimate: g.estimate }))
    }
  }

  return {
    request,
    answered,
    precheck,
    takeGrant,
    hasGrant,
    restore,
    bindJob,
    recordSpend,
    threadEnded,
    release,
    mine,
    setEstimator: (fn: ModelUseEstimator | undefined) => void (estimator = fn),
    // The agents of a project with an open request or a ready grant (whose thread's end matters).
    holders: (projectId: string): string[] => [...new Set([...[...cards.values()].filter((c) => c.projectId === projectId).map((c) => c.agentId), ...grants.filter((g) => g.state === 'ready' && g.projectId === projectId).map((g) => g.agentId)])],
    grants: () => grants.map((g) => ({ ...g })),
    open: () => cards.size
  }
}

export type ModelUse = ReturnType<typeof createModelUse>

// The card, in plain words (no code, file names or version numbers).
export function modelUseItem(p: { key: string; projectId: string; agentId: string; thread: string; card: ModelUseCard }): RaiseInput {
  const who = p.agentId === 'orchestrator' ? 'The orchestrator' : 'A helper'
  return {
    source: 'modeluse',
    key: p.key,
    projectId: p.projectId,
    agentId: p.agentId,
    thread: p.thread,
    original: {
      question: `${who} wants to use a paid Evani model for: ${stripEnd(clip(p.card.purpose, 200))}. Approve one choice?`,
      reason: 'It would spend your Evani credits. Each choice shows the helper’s own estimate; the real cost can differ, and making a good result can take more than one try.',
      impact: 'Nothing is spent. The helper carries on without a paid model and tells you what it couldn’t do.',
      options: modelUseButtons(p.card)
    },
    choicesOnly: true,
    modelUse: p.card
  }
}

// The card's answer as the gate takes it: the user's own click, or a CEO mode decision (OWN-13: paid AI credits within
// his plan are not spending; the credits precheck runs before CEO mode decides, so a top-up stays his). Never an away,
// EVANI AI, Burn mode or agent answer. `option`: the button picked, or null. Before the fifth review's S4, a CEO
// "Approve" was logged as decided but granted nothing, and the card left his view.
export function modelUseAnswerOf(r: Pick<AskRequest, 'state' | 'auto' | 'decidedBy' | 'answer' | 'original'>): { option: number | null; byUser: boolean } {
  const byUser = r.state === 'answered' && byOwnerOrCeo(r)
  const picked = byUser ? (r.original?.options ?? []).indexOf(r.answer ?? '') : -1
  return { option: picked >= 0 ? picked : null, byUser }
}

// Evani.App's own quote for a media option, from the model's capability list and the settings the agent
// named (more seconds, a higher resolution or a reference video cost more). Undefined: no quote for it.
export const mediaOptionEstimate: ModelUseEstimator = (id, o) => {
  const s = o.settings
  const cap = mediaCapability(id)
  if (!cap) return undefined
  // A billable reference video is charged per second like the clip itself (the price list's maximum counts
  // it the same way), so its seconds are added to the clip's for the estimate.
  const refSeconds = s?.reference_video_seconds && cap.pricing.inputVideoBillable ? Math.ceil(s.reference_video_seconds) : 0
  const seconds = refSeconds ? Number(s?.seconds ?? cap.options.seconds?.default ?? 5) + refSeconds : s?.seconds
  const n = estimateMediaCredits(id, { options: { seconds, resolution: s?.resolution, width: s?.width, height: s?.height } })
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined // a size it doesn't price: no figure
}

export { MODEL_USE_DENY }
