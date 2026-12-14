// Model providers of your own: any model with a web address that speaks Anthropic's messages
// format (Ollama, LM Studio 0.4.1+, or a hosted server), next to the built-in Claude and OpenAI
// accounts. Chris (2026-10-15): "people need the ability to add their own models ... if they tell
// their AI to add a local model, that should be capable." Docs: docs/model-providers.md.
//
// How it runs: a Claude Code session (the chat, or a worker in a session of its own) started
// with ANTHROPIC_BASE_URL set to the provider's address, ANTHROPIC_AUTH_TOKEN set to its key (or
// any text for a local server), an empty ANTHROPIC_API_KEY, and the provider's model for every
// model slot. That is only ever that session's own environment (providerSessionEnv,
// withProviderEnv): Evani.App's own environment and every other session are untouched.
//
// Where it's kept (main/modelProvidersCore.ts): %APPDATA%\Evani.App\model-providers.json (no
// secrets) and model-providers-keys.bin (keys, encrypted like the OpenAI accounts' keys). Both
// are in the user's data folder, which updates never write (tests/modelProviders.test.mjs).
//
// Pure: no Node, no Electron. The window, the main process and tests use it.
//
// Usage policies (src/shared/usagePolicy.ts): each provider may carry one (what it is for, what not,
// limits, licence), and the same file keeps the local generators (src/shared/localGenerators.ts,
// e.g. LTX-2.3 video) under `generators`. Old files without either still load (no policy: ask first).

import { normalisePolicy, parsePolicyArg, type UsagePolicy } from './usagePolicy'
import { normaliseGenerators, type LocalGenerator } from './localGenerators'
import { currentToggles, modelAllowed } from './modelToggles'
import { isRunpodEndpoint, runpodBaseUrl } from './providerEndpoint'
import type { ModelConnectionCheck } from './modelSetup'
import { providerPromptIdentity, providerSystemPrompt } from './runtimeIdentity'
import { LOCAL_DISALLOWED_BUILTINS, localContextWarning, localToolServers, localToolsSmall, withLocalToolNote, withSizedToolNote } from './localToolSet'
import { isVisibleText } from './cardContract'

// The remove card's words: a plain face (its web address may stay; model ids never), and the exact
// address, model ids and projects under Details (raw).
export function removeCardText(p: { name: string; baseUrl: string; models: string[]; keyRef?: string }, users: string[]): { label: string; detail: string; raw: string } {
  const name = isVisibleText(p.name) ? `“${p.name}”` : 'this model connection'
  const back = users.length
    ? users.every((u) => isVisibleText(u))
      ? `. These projects go back to Claude: ${users.join(', ')}`
      : `. ${users.length} project${users.length === 1 ? '' : 's'} using it go${users.length === 1 ? 'es' : ''} back to Claude`
    : ''
  const where = /^https?:\/\//i.test(p.baseUrl) && isVisibleText(p.baseUrl) ? p.baseUrl : 'Its address is under Details'
  const n = p.models.length
  return {
    label: `Remove ${name} from Evani.App?`,
    detail: `${where} · ${n} model${n === 1 ? '' : 's'}${back}${p.keyRef ? '. Its saved key is forgotten.' : ''}`,
    raw: [`Name: ${p.name}`, `Address: ${p.baseUrl}`, `Models: ${p.models.join(', ') || 'none'}`, users.length ? `Used by: ${users.join(', ')}` : ''].filter(Boolean).join('\n')
  }
}

export const PROVIDER_ID_PREFIX = 'mp-'
const ID = /^mp-[a-z0-9]{4,32}$/

export const isModelProviderId = (id: unknown): id is string => typeof id === 'string' && ID.test(id)

// Any text works as the token for a local server that checks none (Ollama, LM Studio).
export const LOCAL_TOKEN = 'evani-local'

// Ollama advises a context of 64k tokens or more for Claude Code.
export const SMALL_CONTEXT = 64_000

export interface ModelProviderCaps {
  tools: boolean | null // can it make tool calls (run agent work)? null: not confirmed
  images: boolean // does it take pictures
  imageVerification?: ImageVerification
  toolVerification?: ToolVerification
  contextTokens?: number // its context window, when known
}
export interface ImageVerification {
  probe: 'evani-color-order-v1'
  baseUrl: string
  model: string
  at: number
  challengeHash: string
  responseHash: string
}
export type ToolVerification = Omit<ImageVerification, 'probe'> & { probe: 'evani-tool-result-v2' }
export function toolVerificationFor(value: unknown, baseUrl: string, model: string): ToolVerification | undefined {
  const v = value as ToolVerification | undefined
  if (!v || v.probe !== 'evani-tool-result-v2' || v.challengeHash !== v.responseHash) return undefined
  const checked = imageVerificationFor({ ...v, probe: 'evani-color-order-v1' }, baseUrl, model)
  return checked ? { ...checked, probe: 'evani-tool-result-v2' } : undefined
}
export function imageVerificationFor(value: unknown, baseUrl: string, model: string): ImageVerification | undefined {
  const v = value as ImageVerification | undefined
  if (!v || typeof model !== 'string' || !model || v.probe !== 'evani-color-order-v1' || v.baseUrl !== baseUrl || v.model !== model || !Number.isFinite(v.at) || v.at < 0 || !/^[a-f0-9]{64}$/.test(v.challengeHash) || !/^[a-f0-9]{64}$/.test(v.responseHash)) return undefined
  return { probe: v.probe, baseUrl, model, at: v.at, challengeHash: v.challengeHash, responseHash: v.responseHash }
}

// The last test (model_provider_add, or Check again).
export interface ModelProviderCheck {
  at: number
  reachable: boolean
  modelFound: boolean | null // null: the server doesn't list its models
  answered: boolean // a tiny test message got a reply
  toolCalls: 'ok' | 'no' | 'unknown'
  toolVerification?: ToolVerification
  images?: 'ok' | 'no' | 'not-tested'
  imageVerification?: ImageVerification
  message: string // what worked, in plain words
  checks?: ModelConnectionCheck[]
}

export interface ModelProvider {
  id: string // "mp-1a2b3c4d"
  name: string // "Ollama on this PC"
  baseUrl: string // "http://localhost:11434" (no trailing /v1)
  models: string[] // the first is the default
  keyRef?: string // where its key is in the encrypted keys file (never the key)
  keyHint?: string // the key's last four characters
  caps: ModelProviderCaps
  modelCaps?: Record<string, ModelProviderCaps> // capabilities belong to a model, not its server
  addedAt: number
  check?: ModelProviderCheck
  policy?: UsagePolicy // what it is for (usagePolicy.ts); none: ask the user first
  // Stage 6 T12: a server that speaks only OpenAI's chat format (POST /v1/chat/completions); its sessions and its check go
  // through the format bridge (main/formatBridge.ts) while tools.formatBridge is on. Absent: Anthropic's Messages format.
  format?: 'openai'
}

export interface ModelProvidersFile {
  version: 1
  providers: ModelProvider[]
  generators?: LocalGenerator[] // local generators (localGenerators.ts)
}

export const emptyProvidersFile = (): ModelProvidersFile => ({ version: 1, providers: [] })

// What the window sees: no key reference, plus the plain marks.
export interface ModelProviderView extends Omit<ModelProvider, 'keyRef'> {
  managedCloud?: true
  cloudParentId?: string // virtual picker identity; credentials/wallet remain on the parent
  modelLabels?: Record<string, string>
  modelModes?: Record<string, import('./modelToggles').ModelMode>
  modelEfforts?: Record<string, string[]>
  disabledModelEfforts?: Record<string, string[]>
  aliases?: string[] // old account-owned cloud IDs, never additional picker rows
  aliasModels?: Record<string, string>
  inactiveModels?: string[] // saved cloud choices that require explicit recovery
  hasKey: boolean
  badge: ProviderBadgeLabel
  chatOnly: boolean // it can't make tool calls
  warning?: string // e.g. a small context, in plain words
}

export type ProviderBadgeLabel = 'Local' | 'Custom' | 'Runpod'

// ---- Addresses ----

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return ''
  }
}

// This PC or the home network: localhost, 127.x, ::1, 10.x, 192.168.x, 172.16-31.x, *.local.
export function isLocalAddress(url: string): boolean {
  const h = hostOf(url)
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || h.endsWith('.local') || h === 'host.docker.internal') return true
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h)
  if (!m || h.split('.').some(part => Number(part) > 255)) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
}

export const badgeOf = (p: Pick<ModelProvider, 'baseUrl'>): ProviderBadgeLabel => (isRunpodEndpoint(p.baseUrl) ? 'Runpod' : isLocalAddress(p.baseUrl) ? 'Local' : 'Custom')

// The address as Claude Code wants it (it adds /v1/messages itself): http(s) only, no
// password, query or fragment, no trailing slash or /v1. "localhost:11434" gets http://.
export function cleanBaseUrl(raw: unknown): { url: string } | { error: string } {
  let s = String(raw ?? '').trim()
  if (!s) return { error: 'Give the model’s web address, e.g. http://localhost:11434 for Ollama.' }
  if (/\s/.test(s)) return { error: 'That web address has spaces in it.' }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { error: 'That isn’t a web address. Use one like http://localhost:11434.' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'The address must start with http:// or https://.' }
  if (!u.hostname) return { error: 'That web address has no server name.' }
  if (u.username || u.password) return { error: 'Don’t put a name or password in the address. Give the key separately (key_name).' }
  if (u.search || u.hash) return { error: 'Leave anything after ? or # off the address.' }
  let p = u.pathname.replace(/\/+$/, '')
  p = p.replace(/\/v1(\/messages|\/models|\/chat\/completions)?$/i, '')
  return runpodBaseUrl(u, p)
}

// ---- Fields ----

const MODEL = /^[A-Za-z0-9_.:/@+-]{1,200}$/

export function modelNameProblem(model: unknown): string | null {
  const m = String(model ?? '').trim()
  if (!m) return 'Give the model’s name, as the server lists it (e.g. qwen3-coder:30b).'
  if (!MODEL.test(m)) return `“${m.slice(0, 60)}” doesn’t look like a model name: use letters, digits and . : / - _ only.`
  return null
}

export function cleanName(raw: unknown, fallback: string): string {
  const n = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
  return n || fallback
}

// A context size given by hand: whole tokens, 1k to 10M.
export function cleanContext(raw: unknown): number | undefined {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1024 || n > 10_000_000) return undefined
  return Math.round(n)
}

// One saved provider, checked field by field: a damaged or hand-edited entry never brings in anything odd.
export function normaliseModelProvider(raw: any): ModelProvider | null {
  if (!raw || typeof raw !== 'object') return null
  if (!isModelProviderId(raw.id)) return null
  const url = cleanBaseUrl(raw.baseUrl)
  if (!('url' in url)) return null
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .map((m: unknown) => String(m ?? '').trim())
    .filter((m: string) => !modelNameProblem(m))
  const unique = [...new Set<string>(models)].slice(0, 50)
  if (!unique.length) return null
  const caps = raw.caps && typeof raw.caps === 'object' ? raw.caps : {}
  const ctx = cleanContext(caps.contextTokens)
  const toolVerification = toolVerificationFor(caps.toolVerification, url.url, unique[0])
  const out: ModelProvider = {
    id: raw.id,
    name: cleanName(raw.name, 'My model'),
    baseUrl: url.url,
    models: unique,
    caps: { tools: caps.tools === true && toolVerification ? true : caps.tools === false ? false : null, ...(toolVerification ? { toolVerification } : {}), images: caps.images === true && !!imageVerificationFor(caps.imageVerification, url.url, unique[0]), ...(imageVerificationFor(caps.imageVerification, url.url, unique[0]) ? { imageVerification: imageVerificationFor(caps.imageVerification, url.url, unique[0]) } : {}), ...(ctx ? { contextTokens: ctx } : {}) },
    addedAt: Number.isFinite(raw.addedAt) ? Number(raw.addedAt) : 0
  }
  if (typeof raw.keyRef === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.keyRef)) out.keyRef = raw.keyRef
  if (out.keyRef && typeof raw.keyHint === 'string' && /^[A-Za-z0-9_-]{1,4}$/.test(raw.keyHint)) out.keyHint = raw.keyHint
  const c = raw.check
  if (c && typeof c === 'object' && Number.isFinite(c.at)) {
    out.check = {
      at: Number(c.at),
      reachable: c.reachable === true,
      modelFound: c.modelFound === true ? true : c.modelFound === false ? false : null,
      answered: c.answered === true,
      toolCalls: c.toolCalls === 'ok' || c.toolCalls === 'no' ? c.toolCalls : 'unknown',
      ...(toolVerificationFor(c.toolVerification, url.url, c.toolVerification?.model) ? { toolVerification: toolVerificationFor(c.toolVerification, url.url, c.toolVerification?.model) } : {}),
      images: c.images === 'ok' && imageVerificationFor(c.imageVerification, url.url, c.imageVerification?.model) ? 'ok' : c.images === 'no' ? 'no' : 'not-tested',
      ...(imageVerificationFor(c.imageVerification, url.url, c.imageVerification?.model) ? { imageVerification: imageVerificationFor(c.imageVerification, url.url, c.imageVerification?.model) } : {}),
      message: typeof c.message === 'string' ? c.message.slice(0, 2000) : ''
    }
  }
  const policy = raw.policy ? normalisePolicy(raw.policy) : null
  if (raw.modelCaps && typeof raw.modelCaps === 'object' && !Array.isArray(raw.modelCaps)) {
    out.modelCaps = Object.fromEntries(unique.flatMap(model => {
      const caps = raw.modelCaps[model]
      if (!caps || typeof caps !== 'object') return []
      const contextTokens = cleanContext(caps.contextTokens)
      const imageVerification = imageVerificationFor(caps.imageVerification, url.url, model)
      const toolVerification = toolVerificationFor(caps.toolVerification, url.url, model)
      return [[model, { tools: caps.tools === true && toolVerification ? true : caps.tools === false ? false : null, ...(toolVerification ? { toolVerification } : {}), images: caps.images === true && !!imageVerification, ...(imageVerification ? { imageVerification } : {}), ...(contextTokens ? { contextTokens } : {}) }]]
    }))
  }
  if (policy) out.policy = policy
  if (raw.format === 'openai') out.format = 'openai'
  return out
}

export function normaliseProvidersFile(raw: any): ModelProvidersFile {
  const list = Array.isArray(raw?.providers) ? raw.providers : []
  const seen = new Set<string>()
  const providers: ModelProvider[] = []
  for (const r of list) {
    const p = normaliseModelProvider(r)
    if (!p || seen.has(p.id)) continue
    seen.add(p.id)
    providers.push(p)
  }
  const generators = normaliseGenerators(raw?.generators)
  return { version: 1, providers, ...(generators.length ? { generators } : {}) }
}

export function providerWarning(p: Pick<ModelProvider, 'caps'>): string | undefined {
  const ctx = p.caps.contextTokens
  // Too small for the tool set at all: say so plainly (own models only; Evani Cloud has no such figure).
  const tooSmall = localContextWarning(ctx)
  if (tooSmall) return tooSmall
  if (ctx && ctx < SMALL_CONTEXT) return `Its context is small (${Math.round(ctx / 1000)}k tokens): agent work needs 64k or more, so long chats may fail.`
  return undefined
}

export function providerView(p: ModelProvider): ModelProviderView {
  const { keyRef, ...rest } = p
  const warning = providerWarning(p)
  return { ...rest, hasKey: !!keyRef, badge: badgeOf(p), chatOnly: p.models.every(model => !!providerUnusable(p, model)), ...(warning ? { warning } : {}) }
}

// Why a provider can't run this project's chat or workers, or null when it can.
export function providerCapabilities(p: Pick<ModelProvider, 'caps'> & Partial<Pick<ModelProvider, 'modelCaps'>>, model?: string): ModelProviderCaps {
  return (model ? p.modelCaps?.[model] : undefined) ?? p.caps
}

export function providerUnusable(p: Pick<ModelProvider, 'caps'> & Partial<Pick<ModelProvider, 'modelCaps' | 'models' | 'baseUrl'>>, model?: string): string | null {
  if (!model && p.models?.length) return p.models.every(id => !!providerUnusable(p, id)) ? providerUnusable(p, p.models[0]) : null
  const caps = providerCapabilities(p, model)
  if (caps.tools === false) return 'Chat only: this model can’t use tools, and Evani.App’s chat and agents need them, so it can’t be picked for a project.'
  if (caps.tools !== true) return 'Agent work needs a verified tool-call round trip for this exact connection. Re-test this model before selecting it for chat or workers.'
  return null
}

// The model to use: the saved one when the provider still lists it, else its first.
export function providerModelFor(p: Pick<ModelProvider, 'models'> & Partial<Pick<ModelProvider, 'caps' | 'modelCaps' | 'baseUrl'>> & Pick<ModelProviderView, 'modelModes'>, saved: string | null | undefined): string {
  const want = String(saved ?? '').trim()
  const usable = (m: string) => !p.caps || !providerUnusable({ ...p, caps: p.caps }, m)
  const toggles = { ...currentToggles(), modes: { ...currentToggles().modes, ...p.modelModes } }
  return (want && p.models.find((m) => m === want && modelAllowed(m, true, toggles) && usable(m))) || p.models.find((m) => modelAllowed(m, false, toggles) && usable(m)) || ''
}

// A provider found by id, or by name (case-insensitive) when the id isn't given.
export function findProvider<T extends Pick<ModelProvider, 'id' | 'name'>>(list: readonly T[], idOrName: string): T | undefined {
  const s = String(idOrName ?? '').trim()
  if (!s) return undefined
  return list.find((p) => p.id === s) ?? list.find((p) => p.name.toLowerCase() === s.toLowerCase())
}

// ---- A session's environment ----

// Sign-in and model settings a provider session must not inherit from elsewhere.
const PROVIDER_CLEARS = /^(ANTHROPIC_[A-Z_]+|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_OAUTH_REFRESH_TOKEN|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CODE_USE_FOUNDRY|CLAUDE_CODE_SUBAGENT_MODEL|CLAUDE_CODE_MAX_CONTEXT_TOKENS|CLAUDE_CODE_MAX_OUTPUT_TOKENS|(?:VIBEDECK|EVANI)_CLOUD_(?:EFFORT_POLICY|ALLOWED_EFFORTS|DEFAULT_EFFORT|PROXY))$/

// The variables that point one Claude Code session at the provider. Every model slot (the main
// one, Opus/Sonnet/Haiku aliases, background work, workers) is the provider's model, so nothing
// asks it for a Claude model it doesn't have.
export function providerSessionEnv(p: Pick<ModelProvider, 'id' | 'baseUrl'>, model: string, key?: string | null): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: p.baseUrl,
    ANTHROPIC_AUTH_TOKEN: key || LOCAL_TOKEN,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    // No calls to Anthropic's own services (updates check, error reports) from a session on another provider.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    VIBEDECK_MODEL_PROVIDER: p.id
  }
}

// A copy of a session's environment pointed at the provider. `base` is never changed.
export function withProviderEnv(base: Record<string, string | undefined>, providerEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && !PROVIDER_CLEARS.test(k)) out[k] = v
  return { ...out, ...providerEnv }
}

// Stage 6 T6 (main/capabilitySessions.ts registers it, read live under tools.capabilities): a provider session's tools
// sized to its model's capability record (shared/toolSizing.ts), pictures in words for a model that can't see, and the
// size note. null: today's path (the switch off or shadow: the shadow is noted there, nothing here changes).
export interface SizedSession {
  servers?: Record<string, any> // the rebuilt servers (undefined: keep them as they are)
  note: string // the size note for its system prompt
}
export type ProviderSizer = (s: { env: Record<string, string>; model: string; keep?: readonly string[]; brief?: readonly string[]; mcpServers?: Record<string, any>; cwd?: string }) => SizedSession | null
let providerSizer: ProviderSizer | null = null
export function setProviderSizer(fn: ProviderSizer | null): void {
  providerSizer = fn
}

// SDK options (orchestrator.ts orchestratorOptions, or a worker's own session) moved onto the
// provider: its environment, its model for the session and for every worker, no effort or
// thinking settings (local servers don't take them). A new object; `options` is unchanged.
// `o.keep`: tools a model of the owner's own keeps besides its smaller set (the orchestrator's own session: Stage 6 T5).
// `o.brief`: the Evani.App tools a helper's brief names, kept first after its core when its tools are sized (Stage 6 T6).
export function applyProviderOptions<O extends Record<string, any>>(options: O, providerEnv: Record<string, string>, model: string, o: { keep?: readonly string[]; brief?: readonly string[] } = {}): O {
  const out: Record<string, any> = { ...options }
  out.env = withProviderEnv((options.env ?? {}) as Record<string, string | undefined>, providerEnv)
  out.model = model
  // Replace the SDK's Claude persona with the app's own role/instructions and
  // actual model identity. Re-render on resume instead of keeping an old snapshot.
  out.systemPrompt = providerSystemPrompt(options.systemPrompt, model)
  // SDK-local discovery works with the Cloud proxy's tool-reference adapter.
  // Keep every MCP server and permission hook; load schemas only when searched.
  // Stage 6 T6, with tools.capabilities on: the tools sized to this model's record (a sizer error keeps today's path).
  let sized: SizedSession | null = null
  try { sized = providerSizer?.({ env: out.env, model, ...(o.keep ? { keep: o.keep } : {}), ...(o.brief?.length ? { brief: o.brief } : {}), ...(out.mcpServers ? { mcpServers: out.mcpServers as Record<string, any> } : {}), ...(typeof options.cwd === 'string' ? { cwd: options.cwd } : {}) }) ?? null } catch { sized = null }
  if (providerEnv.VIBEDECK_CLOUD_PROXY === '1') {
    out.env.ENABLE_TOOL_SEARCH = 'true'
    // Cloud keeps every tool, searched on demand; a model that can't see gets pictures in words.
    if (sized?.servers) out.mcpServers = sized.servers
    if (sized) out.systemPrompt = { ...out.systemPrompt, prompt: withSizedToolNote(out.systemPrompt.prompt, sized.note) }
  } else if (sized) {
    // A model of the owner's own, sized to its record: its tool set, plainer look-alike descriptions, the tool-use note and
    // the size note (what else Evani.App has, and hand_off for it).
    if (sized.servers) out.mcpServers = sized.servers
    out.disallowedTools = [...new Set<string>([...((options.disallowedTools as string[] | undefined) ?? []), ...LOCAL_DISALLOWED_BUILTINS])]
    out.systemPrompt = { ...out.systemPrompt, prompt: withSizedToolNote(withLocalToolNote(out.systemPrompt.prompt), sized.note) }
  }
  // A model of the user's own (not Evani Cloud): the smaller tool set, plainer look-alike descriptions and an explicit
  // tool-use note (shared/localToolSet.ts, docs/tool-compatibility.md). Cloud keeps the full list, searched on demand.
  else if (localToolsSmall(out.env)) {
    const servers = localToolServers(out.mcpServers as Record<string, any> | undefined, o.keep)
    if (servers) out.mcpServers = servers
    out.disallowedTools = [...new Set<string>([...((options.disallowedTools as string[] | undefined) ?? []), ...LOCAL_DISALLOWED_BUILTINS])]
    out.systemPrompt = { ...out.systemPrompt, prompt: withLocalToolNote(out.systemPrompt.prompt) }
  }
  delete out.effort
  if (providerEnv.VIBEDECK_CLOUD_PROXY === '1' && providerEnv.VIBEDECK_CLOUD_EFFORT_POLICY !== 'none') {
    const allowed = (providerEnv.VIBEDECK_CLOUD_ALLOWED_EFFORTS || '').split(',').filter(e => ['low', 'medium', 'high'].includes(e))
    const selected = allowed.includes(options.effort) ? options.effort : providerEnv.VIBEDECK_CLOUD_DEFAULT_EFFORT
    if (selected && allowed.includes(selected)) out.effort = selected
  }
  delete out.fallbackModel
  delete out.maxThinkingTokens
  delete out.thinking
  if (options.agents && typeof options.agents === 'object') {
    const agents: Record<string, any> = {}
    for (const [name, def] of Object.entries(options.agents as Record<string, any>)) {
      const { effort: _e, ...rest } = (def ?? {}) as Record<string, any>
      agents[name] = { ...rest, model, prompt: providerPromptIdentity(typeof rest.prompt === 'string' ? rest.prompt : '', model) }
    }
    out.agents = agents
  }
  out.settings = { ...((options.settings as Record<string, unknown>) ?? {}), availableModels: [model] }
  return out as O
}

// ---- Reading a server's answers ----

// The model names a server lists: Anthropic or OpenAI style ({data: [{id}]}) or Ollama's own ({models: [{name}]}).
export function modelsFromList(body: unknown): string[] | null {
  const b = body as any
  const rows: unknown[] | null = Array.isArray(b?.data) ? b.data : Array.isArray(b?.models) ? b.models : Array.isArray(b) ? b : null
  if (!rows) return null
  const names = rows.map((r: any) => (typeof r === 'string' ? r : (r?.id ?? r?.name ?? r?.model))).filter((n): n is string => typeof n === 'string' && !!n.trim())
  return [...new Set(names.map((n) => n.trim()))]
}

// Whether `model` is in a server's list ("llama3" matches "llama3:latest").
export function modelListed(list: readonly string[], model: string): boolean {
  const want = model.trim().toLowerCase()
  const bare = (s: string) => s.toLowerCase().replace(/:latest$/, '')
  return list.some((m) => m.toLowerCase() === want || bare(m) === bare(want))
}

// The text of a messages reply, or null when it isn't one.
export function replyText(body: unknown): string | null {
  const content = (body as any)?.content
  if (!Array.isArray(content)) return null
  return content
    .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text)
    .join(' ')
    .trim()
}

export const replyUsedTool = (body: unknown, tool: string): boolean => Array.isArray((body as any)?.content) && (body as any).content.some((c: any) => c?.type === 'tool_use' && c.name === tool)

// A server's error message, short.
export function errorText(body: unknown, status: number): string {
  const b = body as any
  const m = b?.error?.message ?? b?.error ?? b?.message
  if (status === 429) return 'the provider is rate-limited or out of capacity (HTTP 429)'
  if (status >= 500) return `the provider is not ready or failed (HTTP ${status}); a Runpod worker may still be starting`
  if (status >= 400 && status < 500 && typeof m === 'string' && /(?:not support|unsupported|not enabled).*tools?|tool.*(?:not support|unsupported|not enabled)/i.test(m)) return 'the model does not support tool calls with its current parser'
  return `the provider rejected or did not understand this request (HTTP ${status})`
}

// A refusal because the model has no tool support ("does not support tools", Ollama).
export const noToolSupport = (status: number, message: string): boolean => status >= 400 && status < 500 && /\btools?\b|function call/i.test(message)

// ---- The model_provider_* tools' arguments ----

export interface AddProviderArgs {
  name: string
  baseUrl: string
  model: string
  keyName?: string // a key in the user's keys folder (key_list), never a key itself
  tools?: boolean
  images?: boolean
  contextTokens?: number
  saveAnyway: boolean
  policy?: UsagePolicy // given in the call (usagePolicy.ts)
  policyFile?: string // a file to read it from once (CAPABILITIES.md and the like)
  format?: 'openai' // Stage 6 T12: the server speaks only OpenAI's chat format (format: "openai")
}

const looksLikeKey = (s: string) => /^(sk-|sk_|xai-|gsk_|hf_|AIza)[A-Za-z0-9_-]{8,}/.test(s) || (s.length >= 32 && !/\s/.test(s) && /[0-9]/.test(s) && /[A-Za-z]/.test(s) && !/[()]/.test(s) && !/\.(txt|env|json)\b/i.test(s))

export function parseAddArgs(raw: unknown): { ok: true; value: AddProviderArgs } | { ok: false; error: string } {
  const a = (raw ?? {}) as Record<string, unknown>
  for (const k of ['key', 'api_key', 'apiKey', 'token', 'password']) {
    if (a[k] !== undefined) return { ok: false, error: 'Never pass a key to this tool. Put it in the user’s keys folder and pass its name as key_name (see key_list); Evani.App asks the user on a card before using it.' }
  }
  const url = cleanBaseUrl(a.base_url)
  if (!('url' in url)) return { ok: false, error: url.error }
  const model = String(a.model ?? '').trim()
  const mp = modelNameProblem(model)
  if (mp) return { ok: false, error: mp }
  const keyName = a.key_name === undefined || a.key_name === null ? undefined : String(a.key_name).trim()
  if (keyName !== undefined && !keyName) return { ok: false, error: 'key_name is empty: leave it out when the server needs no key.' }
  if (keyName && looksLikeKey(keyName)) return { ok: false, error: 'key_name looks like a key itself. Pass the key’s name as key_list shows it, never its value.' }
  if (keyName && !isLocalAddress(url.url) && url.url.startsWith('http://')) return { ok: false, error: 'A key would travel unencrypted to that address: use its https:// address.' }
  for (const k of ['tools', 'images', 'save_anyway']) {
    if (a[k] !== undefined && typeof a[k] !== 'boolean') return { ok: false, error: `${k} must be true or false.` }
  }
  let contextTokens: number | undefined
  if (a.context_tokens !== undefined) {
    contextTokens = cleanContext(a.context_tokens)
    if (!contextTokens) return { ok: false, error: 'context_tokens must be a whole number of tokens between 1024 and 10000000.' }
  }
  const host = hostOf(url.url)
  const name = cleanName(a.name, isLocalAddress(url.url) ? `Local model (${host})` : host)
  const pol = parsePolicyArg(a.policy, name, Date.now())
  if (!pol.ok) return { ok: false, error: pol.error }
  // Stage 6 T12: which format the server speaks; "openai" for one that answers only OpenAI's chat format (the format bridge).
  const fmt = a.format === undefined || a.format === null ? 'anthropic' : String(a.format).trim().toLowerCase()
  if (fmt !== 'anthropic' && fmt !== 'openai') return { ok: false, error: 'format must be "anthropic" (the default: the server answers Anthropic’s messages format) or "openai" (it answers only OpenAI’s chat format).' }
  let policyFile: string | undefined
  if (a.policy_file !== undefined && a.policy_file !== null) {
    policyFile = String(a.policy_file).trim()
    if (!policyFile || policyFile.length > 500 || !/.(md|markdown|txt)$/i.test(policyFile)) return { ok: false, error: 'policy_file must be the full path of a .md or .txt file that says what the model can and can’t do.' }
  }
  return {
    ok: true,
    value: {
      name,
      baseUrl: url.url,
      model,
      ...(keyName ? { keyName } : {}),
      ...(typeof a.tools === 'boolean' ? { tools: a.tools } : {}),
      ...(typeof a.images === 'boolean' ? { images: a.images } : {}),
      ...(contextTokens ? { contextTokens } : {}),
      saveAnyway: a.save_anyway === true,
      ...(pol.value ? { policy: pol.value } : {}),
      ...(policyFile ? { policyFile } : {}),
      ...(fmt === 'openai' ? { format: 'openai' as const } : {})
    }
  }
}

export function parseRemoveArgs(raw: unknown): { ok: true; value: { provider: string } } | { ok: false; error: string } {
  const p = String((raw as any)?.provider ?? '').trim()
  if (!p) return { ok: false, error: 'Say which provider to remove: its id (mp-…) or name, as model_provider_list shows it.' }
  if (p.length > 80) return { ok: false, error: 'That provider name is too long.' }
  return { ok: true, value: { provider: p } }
}

// ---- The picker's words ----

// The line under a provider's name in the account menu.
export function providerDetail(v: Pick<ModelProviderView, 'badge' | 'chatOnly' | 'caps' | 'models'>, model?: string): string {
  return [
    model ?? v.models[0],
    v.chatOnly ? 'chat only' : v.caps.tools === null ? 'tool calls not confirmed' : '',
    v.caps.contextTokens ? `${Math.round(v.caps.contextTokens / 1000)}k context` : ''
  ]
    .filter(Boolean)
    .join(' · ')
}
