// A project on a model of the user's own (Project.chatProvider: a local Ollama or LM Studio model,
// or any server that speaks Anthropic's messages format; src/shared/modelProviders.ts) runs with no
// Claude sign-in at all: its chat, its workers, its helpers and its QQloop reviewer all go to that
// provider. These are the pure rules for it; the main process wires them in (chat.ts, claude.ts,
// qqReviewer.ts, accountAuto.ts, workerRouteCore.ts).
//
//   projectRunsWithoutClaude  the hook for readiness wording (aiReady.ts, ClaudeStatus.tsx, tours):
//                             true means never say this project "needs Claude"
//   onOwnModel                is the project set to run on its own model (saved or not)
//   providerHelperArgs        a `claude -p` helper's arguments moved onto the provider's model
//   probeProvider             does the provider answer right now (before the chat starts)
//   probeReason               why it can't be used, in plain words
//   ownModelDown              is a chat's readiness the "can't reach your model" state
//
// Nothing here ever falls back to Claude: when the provider can't be used, callers say so plainly,
// and only the user's own "Switch this project to Claude" moves the project back.

import type { ClaudeReadiness, Project } from './types'
import { LOCAL_TOKEN, isModelProviderId, modelListed, modelsFromList, type ModelProviderView } from './modelProviders'
import { isRunpodEndpoint } from './providerEndpoint'
import { providerHttp } from './providerHttp'
import { providerSystemPrompt } from './runtimeIdentity'

// ---- Which projects ----

export const onOwnModel = (project: Pick<Project, 'chatProvider'> | null | undefined): boolean => !!project?.chatProvider

// True when the project's chat runs on a saved model of the user's own that can run agent work
// (not "chat only"). For the readiness wording: such a project never needs Claude, and counts as
// ready once its provider answers (chat.ts's readiness then says 'ready', or carries `ownModel`
// when it can't be reached).
export function projectRunsWithoutClaude(project: Pick<Project, 'chatProvider'> | null | undefined, providers: readonly Pick<ModelProviderView, 'id' | 'caps'>[]): boolean {
  const id = project?.chatProvider
  if (!id) return false
  const p = providers.find((x) => x.id === id)
  return !!p && p.caps.tools === true
}

// The chat's readiness says its own model can't be reached (chat.ts): messages wait, nothing
// switches to Claude by itself.
export const ownModelDown = (r: ClaudeReadiness | null | undefined): boolean => r?.state === 'error' && !!r.ownModel

// Which model of the user's own a project's side session (the QQloop reviewer) runs on: the
// builder's own provider when the builder is a worker on one, else the project's chat provider.
// null: neither, so it runs on Claude as before.
export function sideSessionProvider(
  project: Pick<Project, 'chatProvider' | 'chatProviderModel'> | null | undefined,
  account: string
): { id: string; model: string | null } | null {
  if (isModelProviderId(account)) return { id: account, model: null }
  if (project?.chatProvider) return { id: project.chatProvider, model: project.chatProviderModel ?? null }
  return null
}

// ---- Helpers (`claude -p`, claude.ts runClaude) ----

// Flags a provider doesn't take (local servers have no effort or thinking settings), with their values.
const DROPPED_WITH_VALUE = new Set(['--effort', '--fallback-model', '--max-thinking-tokens'])

// A helper's arguments for a run on the provider: its model in place of any Claude model, and no
// effort, fallback or thinking settings. A new array; `args` is unchanged.
export function providerHelperArgs(args: readonly string[], model: string): string[] {
  const out: string[] = []
  let hadModel = false
  const system: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const eq = a.indexOf('=')
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a
    if (DROPPED_WITH_VALUE.has(flag)) {
      if (eq < 0 || !a.startsWith('--')) i++ // its value is the next argument
      continue
    }
    if (flag === '--system-prompt' || flag === '--append-system-prompt') {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i]
      if (value) system.push(value)
      continue
    }
    if (flag === '--model') {
      if (eq < 0 || !a.startsWith('--')) i++
      if (!hadModel) out.push('--model', model)
      hadModel = true
      continue
    }
    out.push(a)
  }
  if (!hadModel) out.push('--model', model)
  out.push('--system-prompt', providerSystemPrompt(system, model).prompt)
  return out
}

// ---- Does it answer ----

export type ProbeOutcome =
  | { ok: true; models: string[] | null }
  | { ok: false; kind: 'refused' | 'address' | 'timeout' | 'key' | 'model' | 'other'; detail?: string }

export interface ProbeTarget {
  baseUrl: string
  token?: string | null
  model: string
  authStyle?: 'bearer'
}

export interface ProbeDeps {
  fetch: typeof fetch
  timeoutMs?: number // each request (default 5 s)
  signal?: AbortSignal
}

// The target a session's environment points at (providerSessionEnv's ANTHROPIC_BASE_URL and token).
export function probeTargetOf(env: Record<string, string>, model: string): ProbeTarget {
  const baseUrl = String(env.ANTHROPIC_BASE_URL ?? '').replace(/\/+$/, '')
  let cloudProxy = false
  try { const url = new URL(baseUrl); cloudProxy = env.VIBEDECK_CLOUD_PROXY === '1' && url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password } catch { /* handled by the probe */ }
  return { baseUrl, token: env.ANTHROPIC_AUTH_TOKEN || null, model, ...(cloudProxy ? { authStyle: 'bearer' as const } : {}) }
}

function failureKind(e: unknown): ProbeOutcome {
  const err = e as Error & { cause?: { code?: string; message?: string }; code?: string }
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return { ok: false, kind: 'timeout' }
  const code = err?.cause?.code ?? err?.code ?? ''
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { ok: false, kind: 'refused', detail: code }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { ok: false, kind: 'address', detail: code }
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return { ok: false, kind: 'timeout' }
  if (err instanceof TypeError && /invalid url|failed to parse url/i.test(String(err.message) + String(err.cause?.message ?? ''))) return { ok: false, kind: 'address' }
  return { ok: false, kind: 'other', detail: (err?.cause?.message ?? err?.message ?? String(e)).slice(0, 160) }
}

// Ask the provider for its model list (Anthropic/OpenAI style, then Ollama's own). Any HTTP answer
// means it is running; 401/403 means the key was refused or is missing; a list without the model
// means it doesn't have that model any more. Sends only the provider's own token.
export async function probeProvider(t: ProbeTarget, d: ProbeDeps): Promise<ProbeOutcome> {
  try { new URL(t.baseUrl) } catch { return { ok: false, kind: 'address' } }
  const runpod = isRunpodEndpoint(t.baseUrl)
  const ms = d.timeoutMs ?? (runpod ? 60_000 : 5_000)
  const token = t.token || LOCAL_TOKEN
  const headers: Record<string, string> = { 'anthropic-version': '2023-06-01', authorization: `Bearer ${token}` }
  // The app-owned Cloud proxy rejects ambiguous dual authentication. Existing
  // direct providers keep their compatibility headers; only its bound session
  // identifies the loopback proxy, never a model name or an arbitrary URL.
  if (t.authStyle !== 'bearer') headers['x-api-key'] = token
  let answered = false
  let refusedKey = false
  let listed: string[] | null = null
  for (const p of runpod ? ['/v1/models'] : ['/v1/models', '/api/tags']) {
    let status: number
    let body: unknown = null
    try {
      const r = await providerHttp(d.fetch, `${t.baseUrl}${p}`, { method: 'GET', headers }, ms, d.signal)
      if ('failed' in r) return { ok: false, kind: r.failed.includes('nothing is listening') ? 'refused' : r.failed.includes('resolved') ? 'address' : r.failed.startsWith('no answer within') ? 'timeout' : 'other', detail: r.failed }
      status = r.status
      body = r.body
    } catch (e) {
      if (!answered) return failureKind(e)
      break
    }
    answered = true
    if (status === 401 || status === 403) refusedKey = true
    else if (status === 429 || status >= 500) return { ok: false, kind: 'other', detail: `model discovery returned HTTP ${status}; the endpoint may be starting or out of capacity. Retry once it is ready` }
    else if (status >= 200 && status < 300) {
      listed = modelsFromList(body)
      if (listed) break
      return { ok: false, kind: 'other', detail: 'model discovery returned an invalid list; saved model availability is not confirmed' }
    }
    else if (status !== 404 && status !== 405) return { ok: false, kind: 'other', detail: `model discovery returned HTTP ${status}` }
  }
  if (refusedKey && !listed) return { ok: false, kind: 'key' }
  if (listed && !modelListed(listed, t.model)) return { ok: false, kind: 'model' }
  return { ok: true, models: listed }
}

// Why the provider can't be used, in plain words (the chat's card and header, a helper's error).
export function probeReason(o: Extract<ProbeOutcome, { ok: false }>, t: Pick<ProbeTarget, 'baseUrl' | 'model'>, name: string): string {
  switch (o.kind) {
    case 'refused':
      return `${name} isn’t running at ${t.baseUrl}. Start it (for Ollama: open the Ollama app), then press Try again.`
    case 'address':
      return `${name}’s address (${t.baseUrl}) can’t be found: it may be the wrong address. Check it, or add the model again with the right one.`
    case 'timeout':
      return `${name} at ${t.baseUrl} didn’t answer in time. It may be busy or still loading; press Try again in a moment.`
    case 'key':
      return `${name} refused the key, or needs one that isn’t saved. Add the model again with its key, then press Try again.`
    case 'model':
      return `${name} doesn’t have ${t.model} any more. Load it there again, or pick another of its models.`
    default:
      return `${name} at ${t.baseUrl} can’t be used right now${o.detail ? ` (${o.detail})` : ''}.`
  }
}

// The session one provider gives (modelProviderTool.ts providerSessionFor), as far as this file needs.
export interface OwnModelSession {
  id: string
  name: string
  model: string
  env: Record<string, string>
}

export interface CheckOwnModelDeps {
  session: (id: string, model?: string | null) => OwnModelSession | { error: string }
  views: () => readonly Pick<ModelProviderView, 'id' | 'name'>[]
  fetch: typeof fetch
  timeoutMs?: number
}

// Before a project's chat starts on its own model (chat.ts): can it be used right now? Never throws;
// a failure carries the provider's name and the plain reason for the chat's card.
export async function checkOwnModel(id: string, model: string | null | undefined, d: CheckOwnModelDeps): Promise<{ ok: true; session: OwnModelSession } | { ok: false; name: string; reason: string }> {
  let name = 'Your own model'
  try {
    name = d.views().find((v) => v.id === id)?.name ?? name
    const s = d.session(id, model)
    if ('error' in s) return { ok: false, name, reason: `${name} can’t be used: ${s.error}` }
    name = s.name
    const target = probeTargetOf(s.env, s.model)
    const r = await probeProvider(target, { fetch: d.fetch, ...(d.timeoutMs ? { timeoutMs: d.timeoutMs } : {}) })
    return r.ok ? { ok: true, session: s } : { ok: false, name, reason: probeReason(r, target, name) }
  } catch (e) {
    return { ok: false, name, reason: `${name} can’t be used right now: ${(e as Error)?.message ?? String(e)}` }
  }
}

// The readiness a chat shows when its own model can't be used (chat.ts).
export function ownModelDownReadiness(provider: { id: string; name: string }, reason: string, now: number): ClaudeReadiness {
  return { state: 'error', reason, ownModel: { id: provider.id, name: provider.name }, since: now }
}

// The chat's session can't be built on the project's own model (orchestrator.ts orchestratorOptions):
// chat.ts turns it into the "can't reach your model" state. Never a reason to run on Claude.
export class OwnModelUnavailable extends Error {
  readonly providerId: string
  readonly providerName: string
  readonly why: string
  constructor(providerId: string, providerName: string, why: string) {
    super(`Your own model ${providerName} can’t be used: ${why}`)
    this.name = 'OwnModelUnavailable'
    this.providerId = providerId
    this.providerName = providerName
    this.why = why
  }
}

// A helper's plain refusal when the project's own model can't run it.
export const helperRefusal = (name: string, why: string): string => `This project runs on ${name}, which can’t be used for this right now: ${why}`
