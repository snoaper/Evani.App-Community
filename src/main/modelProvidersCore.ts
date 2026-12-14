// Model providers of your own (src/shared/modelProviders.ts): the saved list, its keys, and the
// test model_provider_add runs. No Electron: modelProviders.ts wires it to safeStorage and the
// data folder; tests/modelProviders.test.mjs drives it with a stand-in and a fake local server.
//
// Where things are (the user's data folder, %APPDATA%\Evani.App; private: dataGuardCore.ts):
//   model-providers.json      the providers, without secrets (name, address, models, capability
//                             flags, the last test, and only a reference to a key)
//   model-providers-keys.bin  their keys, encrypted with Electron safeStorage (Windows DPAPI), the
//                             same way as the OpenAI accounts' keys (providerAccountsCore.ts).
// Updates and installs never write these files (they only touch the install folder and the data
// folder's update/, update-reports/ and logs/), so they survive an update byte for byte. The
// store writes them only when you change something, and never over a file it couldn't read.
//
// The test (checkProvider) talks only to the address you gave: GET /v1/models (or Ollama's
// /api/tags) to see the model is there, one tiny message, and one tiny tool call. Tests point it
// at a fake server; nothing here talks to the internet by itself.

import fs from 'node:fs'
import { atomicRenameSync } from './atomicRenameCore'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  emptyProvidersFile,
  errorText,
  modelListed,
  modelsFromList,
  noToolSupport,
  normaliseProvidersFile,
  normaliseModelProvider,
  providerWarning,
  replyText,
  replyUsedTool,
  LOCAL_TOKEN,
  imageVerificationFor,
  toolVerificationFor,
  type ModelProvider,
  type ModelProviderCaps,
  type ModelProviderCheck,
  type ModelProvidersFile
} from '../shared/modelProviders'
import type { UsagePolicy } from '../shared/usagePolicy'
import type { LocalGenerator } from '../shared/localGenerators'
import { isRunpodEndpoint, sameProviderEndpoint } from '../shared/providerEndpoint'
import { providerHttp } from '../shared/providerHttp'
import { localContextWarning } from '../shared/localToolSet'
import type { ModelConnectionCheck } from '../shared/modelSetup'
import { imageCapabilityChallenge, imageCapabilityAnswer, capabilityResponseHash, IMAGE_PROBE_VERSION } from './modelCapabilityProbeCore.mts'

export const PROVIDERS_FILE = 'model-providers.json'
export const PROVIDER_KEYS_FILE = 'model-providers-keys.bin'

// The two files, in the user's data folder.
export function modelProviderPaths(dataDir: string): { file: string; keys: string } {
  return { file: path.join(dataDir, PROVIDERS_FILE), keys: path.join(dataDir, PROVIDER_KEYS_FILE) }
}

export interface ModelProviderStoreDeps {
  dataDir: string
  canEncrypt: () => boolean
  encrypt: (text: string) => Buffer
  decrypt: (data: Buffer) => string
  newId: () => string
  now: () => number
}

const writeAtomic = (file: string, data: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  atomicRenameSync(tmp, file)
}

const keyHintOf = (key: string): string => (key.length >= 8 ? key.slice(-4).replace(/[^A-Za-z0-9_-]/g, '') : '')

export interface ProviderInput {
  name: string
  baseUrl: string
  model: string
  caps: ModelProviderCaps
  check?: ModelProviderCheck
  key?: string // saved encrypted; only its reference goes in the file
  policy?: UsagePolicy // its usage policy (usagePolicy.ts); left out: the saved one stays
  format?: 'openai' // Stage 6 T12: it speaks only OpenAI's chat format (run through the format bridge)
}

export function createModelProviderStore(d: ModelProviderStoreDeps) {
  const paths = modelProviderPaths(d.dataDir)
  let data: ModelProvidersFile | null = null
  let damaged: string | null = null // the file is there but can't be read: never written over
  let keys: Record<string, string> | null = null
  let keysDamaged = false

  const load = (): ModelProvidersFile => {
    if (data) return data
    damaged = null
    if (!fs.existsSync(paths.file)) return (data = emptyProvidersFile())
    try {
      const raw = JSON.parse(fs.readFileSync(paths.file, 'utf8'))
      if (raw?.version !== 1 || !Array.isArray(raw.providers)) throw new Error('Unsupported or damaged provider-list format.')
      data = normaliseProvidersFile(raw)
      if (data.providers.length !== raw.providers.length) damaged = 'Some provider entries are invalid; the original file is preserved.'
    } catch (e) {
      damaged = (e as Error).message
      data = emptyProvidersFile()
    }
    return data
  }
  const save = () => {
    load()
    if (damaged) throw new Error(`Your saved model list (${PROVIDERS_FILE}) can’t be read, so Evani.App won’t write over it. Fix or move that file first.`)
    writeAtomic(paths.file, `${JSON.stringify(data, null, 2)}\n`)
  }

  const sec = (): Record<string, string> => {
    if (keys) return keys
    const out: Record<string, string> = {}
    try {
      if (fs.existsSync(paths.keys)) {
        const parsed = JSON.parse(d.decrypt(fs.readFileSync(paths.keys)))
        if (parsed?.version !== 1 || !parsed.keys || typeof parsed.keys !== 'object' || Array.isArray(parsed.keys)) throw new Error('Invalid key store')
        for (const [k, v] of Object.entries(parsed.keys)) {
          if (typeof v !== 'string' || !v) throw new Error('Invalid key entry')
          out[k] = v
        }
      }
    } catch {
      keysDamaged = true
      // Reads fail closed, and a later save must never replace the unreadable vault.
      return (keys = {})
    }
    return (keys = out)
  }
  const saveSec = () => {
    sec()
    if (keysDamaged) throw new Error('The saved provider keys cannot be read. The encrypted file is preserved; restore it or repair account access before changing keys.')
    if (!d.canEncrypt()) throw new Error('This computer can’t encrypt saved keys, so Evani.App won’t save one.')
    writeAtomic(paths.keys, d.encrypt(JSON.stringify({ version: 1, keys: sec() })))
  }

  const find = (id: string): ModelProvider => {
    const p = load().providers.find((x) => x.id === id)
    if (!p) throw new Error('That model provider isn’t saved in Evani.App.')
    return p
  }
  const copy = (p: ModelProvider): ModelProvider => JSON.parse(JSON.stringify(p))

  return {
    paths,
    damaged: (): string | null => (load(), damaged),
    list: (): ModelProvider[] => load().providers.map(copy),
    get: (id: string): ModelProvider | undefined => {
      const p = load().providers.find((x) => x.id === id)
      return p ? copy(p) : undefined
    },
    // A new provider, or the one already saved at the same address (its model is added to its list).
    save(input: ProviderInput): { provider: ModelProvider; added: boolean } {
      const imageVerification = imageVerificationFor(input.caps.imageVerification, input.baseUrl, input.model)
      const toolVerification = toolVerificationFor(input.caps.toolVerification, input.baseUrl, input.model)
      input = { ...input, caps: { ...input.caps, tools: input.caps.tools === true && toolVerification ? true : input.caps.tools === false ? false : null, toolVerification, images: input.caps.images && !!imageVerification, imageVerification } }
      load()
      if (damaged) save() // throws: never write over an unreadable file
      const same = data!.providers.find((p) => sameProviderEndpoint(p.baseUrl, input.baseUrl))
      const p: ModelProvider = same ? copy(same) : {
        id: `mp-${d.newId().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`,
        name: input.name,
        baseUrl: input.baseUrl,
        models: [],
        caps: input.caps,
        addedAt: d.now()
      }
      if (same) {
        p.name = input.name || p.name
      }
      if (same && input.key && input.key !== sec()[same.keyRef ?? same.id]) {
        // A new credential may route to another provider account/deployment.
        // Only the selected model was re-tested with that credential.
        const clearImage = (caps: ModelProviderCaps): ModelProviderCaps => { const { imageVerification: _old, toolVerification: _tools, ...rest } = caps; return { ...rest, tools: null, images: false } }
        p.caps = clearImage(p.caps)
        if (p.modelCaps) p.modelCaps = Object.fromEntries(Object.entries(p.modelCaps).map(([model, caps]) => [model, clearImage(caps)]))
      }
      // Migrate legacy provider-wide capabilities once, then update only this model.
      p.modelCaps = { ...Object.fromEntries(p.models.map(model => [model, { ...p.caps }])), ...p.modelCaps, [input.model]: { ...input.caps } }
      if (!same || p.models[0] === input.model) p.caps = input.caps
      if (!p.models.includes(input.model)) p.models = same ? [...p.models, input.model] : [input.model]
      if (input.check) p.check = input.check
      if (input.policy) p.policy = input.policy
      if (input.format) p.format = input.format
      // Stage a replacement under a fresh reference. The metadata rename is the
      // commit point: failure/crash before it leaves the previous credential active.
      const previousKeys = { ...sec() }
      let newKeyRef: string | undefined
      if (input.key) {
        newKeyRef = sec()[p.id] || p.keyRef ? `key-${randomUUID()}` : p.id
        sec()[newKeyRef] = input.key
        try {
          saveSec()
        } catch (e) {
          keys = previousKeys
          throw e
        }
        p.keyRef = newKeyRef
        const hint = keyHintOf(input.key)
        if (hint) p.keyHint = hint
        else delete p.keyHint
      }
      const before = data!
      data = { ...before, providers: same ? before.providers.map(row => row.id === p.id ? p : row) : [...before.providers, p] }
      try { save() } catch (e) {
        data = before
        if (newKeyRef) {
          keys = previousKeys
          // A failed cleanup can leave an unused encrypted entry, but cannot
          // replace the credential referenced by the unchanged metadata.
          try { saveSec() } catch { /* Preserve the active key and original error. */ }
        }
        throw e
      }
      if (input.key && same?.keyRef && same.keyRef !== p.keyRef && !data.providers.some(row => row.keyRef === same.keyRef)) {
        delete sec()[same.keyRef]
        try { saveSec() } catch { /* The new reference is committed; old encrypted data can be cleaned later. */ }
      }
      return { provider: copy(p), added: !same }
    },
    update(id: string, changes: Partial<Pick<ModelProvider, 'name' | 'check' | 'caps' | 'models'>> & { policy?: UsagePolicy | null }): ModelProvider {
      const p = copy(find(id)), before = data!
      if (changes.policy === null) delete p.policy
      else if (changes.policy) p.policy = changes.policy
      if (changes.name !== undefined) p.name = changes.name
      if (changes.check !== undefined) p.check = changes.check
      if (changes.caps !== undefined) p.caps = changes.caps
      if (changes.models?.length) {
        if (JSON.stringify(changes.models) !== JSON.stringify(p.models)) delete p.check
        p.models = changes.models
      }
      const checked = normaliseModelProvider(p)
      if (!checked) throw new Error('Invalid model provider update.')
      data = { ...before, providers: before.providers.map(row => row.id === id ? checked : row) }
      try { save() } catch (e) { data = before; throw e }
      return copy(checked)
    },
    // Forget a provider and its key.
    remove(id: string): void {
      const p = find(id)
      sec()
      if (p.keyRef && keysDamaged) throw new Error('The encrypted provider-key file cannot be read, so this connection was not removed.')
      const before = data!
      data = { ...before, providers: before.providers.filter((x) => x.id !== p.id) }
      try { save() } catch (e) { data = before; throw e }
      if (p.keyRef && sec()[p.keyRef]) {
        delete sec()[p.keyRef]
        saveSec()
      }
    },
    // Local generators (src/shared/localGenerators.ts), kept in the same file.
    generators: (): LocalGenerator[] => (load().generators ?? []).map((g) => JSON.parse(JSON.stringify(g))),
    // Adds a generator, or replaces the saved one with the same id.
    saveGenerator(g: LocalGenerator): LocalGenerator {
      load()
      if (damaged) save() // throws: never write over an unreadable file
      const list = data!.generators ?? []
      const at = list.findIndex((x) => x.id === g.id)
      if (at >= 0) list[at] = g
      else list.push(g)
      data!.generators = list
      save()
      return JSON.parse(JSON.stringify(g))
    },
    updateGenerator(id: string, changes: { enabled?: boolean; policy?: UsagePolicy | null; name?: string }): LocalGenerator {
      load()
      const g = (data!.generators ?? []).find((x) => x.id === id)
      if (!g) throw new Error('That local tool isn’t saved in Evani.App.')
      if (changes.enabled !== undefined) g.enabled = changes.enabled
      if (changes.name) g.name = changes.name
      if (changes.policy === null) delete g.policy
      else if (changes.policy) g.policy = changes.policy
      save()
      return JSON.parse(JSON.stringify(g))
    },
    // The saved key (main process only: never sent to the window or an agent).
    key: (id: string): string | undefined => {
      const p = load().providers.find((x) => x.id === id)
      return p?.keyRef ? sec()[p.keyRef] : undefined
    },
    // For masking: every saved key.
    secretValues: (): string[] => Object.values(sec()),
    // Read the files again (after a change by hand).
    reload(): void {
      data = null
      keys = null
      keysDamaged = false
    }
  }
}

export type ModelProviderStore = ReturnType<typeof createModelProviderStore>

// ---- The test: is it there, does it answer, can it use tools ----

export interface CheckDeps {
  fetch: typeof fetch
  now: () => number
  listMs?: number // GET /v1/models (default 8 s)
  messageMs?: number // each test message (default 120 s: a local model may load first)
  signal?: AbortSignal
}

export interface CheckResult extends ModelProviderCheck {
  listed?: string[] // the models the server lists, when it does
  sample?: string // the reply's first words
  error?: string // why it isn't usable, in plain words
  needsKey?: boolean
  contextTokens?: number // the context the server really runs the model with, when it said (not the entered figure)
  contextWarning?: string // set when that (or the entered figure) is too small for Evani.App's local tool set
}

const TOOL = 'evani_ping'

async function call(d: CheckDeps, url: string, init: RequestInit, ms: number): Promise<{ status: number; body: unknown } | { failed: string }> {
  return providerHttp(d.fetch, url, init, ms, d.signal)
}

function headers(key: string | undefined): Record<string, string> {
  const token = key || LOCAL_TOKEN
  return { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': token, authorization: `Bearer ${token}` }
}

export async function checkProvider(o: { baseUrl: string; model: string; key?: string; images?: boolean; contextTokens?: number }, d: CheckDeps): Promise<CheckResult> {
  const runpod = isRunpodEndpoint(o.baseUrl)
  const listMs = d.listMs ?? (runpod ? 60_000 : 8_000)
  const messageMs = d.messageMs ?? (runpod ? 180_000 : 120_000)
  const h = headers(o.key)
  const budget = Math.max(128, Math.floor((o.contextTokens ?? 65536) / 2))
  const textBudget = Math.min(512, budget), toolBudget = Math.min(1024, budget)
  // The direct local/custom transport has no admitted no-effort adapter. Test
  // the default field actually emitted by the Agent SDK; a strict endpoint
  // rejecting it must remain unavailable rather than pass a weaker API probe.
  const sdkDefaultOutput = { effort: 'high' }
  const truncated = (body: unknown) => (body as any)?.stop_reason === 'max_tokens' || (body as any)?.choices?.some((c: any) => c.finish_reason === 'length') === true
  const checks: ModelConnectionCheck[] = [
    { id: 'connection', label: 'Endpoint connection', state: 'not-tested', detail: 'Not reached yet.' },
    { id: 'discovery', label: 'Exact model discovery', state: 'not-tested', detail: 'Not reached yet.' },
    { id: 'text', label: 'Text response', state: 'not-tested', detail: 'Not reached yet.' },
    { id: 'tool-call', label: 'Tool call', state: 'not-tested', detail: 'Not reached yet.' },
    { id: 'tool-result', label: 'Tool result round trip', state: 'not-tested', detail: 'Not reached yet.' },
    { id: 'images', label: 'Image understanding', state: 'not-tested', detail: o.images ? 'Not reached yet.' : 'Not requested; image support stays off.' },
    { id: 'context', label: 'Context capacity', state: 'not-tested', detail: 'The entered context limit is a declaration, not a measured capacity.' }
  ]
  const mark = (id: ModelConnectionCheck['id'], state: ModelConnectionCheck['state'], detail: string) => Object.assign(checks.find(c => c.id === id)!, { state, detail })
  const result = (r: Omit<CheckResult, 'at' | 'message'>): CheckResult => ({ at: d.now(), message: checkMessage(o, r), checks, images: 'not-tested', ...r })

  // 1. Its model list (Anthropic/OpenAI style, then Ollama's own).
  let reachable = false
  let listed: string[] | null = null
  let needsKey = false
  for (const p of runpod ? ['/v1/models'] : ['/v1/models', '/api/tags']) {
    const r = await call(d, `${o.baseUrl}${p}`, { method: 'GET', headers: h }, listMs)
    if ('failed' in r) {
      mark('connection', 'unable', 'The endpoint could not be checked; retry when it is available.')
      mark('discovery', 'unable', 'Model discovery was unavailable, not confirmed missing.')
      if (!reachable) return result({ reachable: false, modelFound: null, answered: false, toolCalls: 'unknown', error: `Couldn’t reach ${o.baseUrl}: ${r.failed}.` })
      break
    }
    reachable = true
    mark('connection', 'passed', 'The endpoint responded.')
    if (r.status === 401 || r.status === 403) needsKey = true
    if (r.status === 429 || r.status >= 500) { mark('discovery', 'unable', 'The server is temporarily unable to list models.'); return result({ reachable, modelFound: null, answered: false, toolCalls: 'unknown', error: errorText(r.body, r.status) }) }
    if (r.status >= 200 && r.status < 300) {
      listed = modelsFromList(r.body)
      if (listed) break
    }
  }
  const modelFound = listed ? modelListed(listed, o.model) : null
  mark('discovery', modelFound === true ? 'passed' : modelFound === false ? 'failed' : 'unable', modelFound === true ? 'The exact requested model is listed.' : modelFound === false ? 'The endpoint listed models but did not include this model.' : 'The endpoint did not provide a model list; absence is not proven.')
  if (modelFound === false) {
    return result({ reachable, modelFound, answered: false, toolCalls: 'unknown', listed: listed!, error: `${o.baseUrl} doesn’t have a model called ${o.model}.` })
  }

  // 2. A tiny message.
  const ask = await call(
    d,
    `${o.baseUrl}/v1/messages`,
    { method: 'POST', headers: h, body: JSON.stringify({ model: o.model, max_tokens: textBudget, output_config: sdkDefaultOutput, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }) },
    messageMs
  )
  if ('failed' in ask) { mark('text', 'unable', 'The text check could not complete.'); return result({ reachable, modelFound, answered: false, toolCalls: 'unknown', ...(listed ? { listed } : {}), error: `The test message failed: ${ask.failed}.` }) }
  if (truncated(ask.body)) { mark('text', 'unable', 'The output limit was reached before the check completed; this does not prove unsupported text.'); return result({ reachable, modelFound, answered: false, toolCalls: 'unknown', error: 'The text check reached its bounded output limit. Nothing was verified.' }) }
  if (ask.status === 401 || ask.status === 403) needsKey = true
  const text = ask.status >= 200 && ask.status < 300 ? replyText(ask.body) : null
  if (text === null) {
    mark('text', ask.status >= 200 && ask.status < 300 ? 'failed' : 'unable', 'The text check did not return a usable answer.')
    const why =
      ask.status === 404
        ? 'Anthropic’s messages format is unavailable at this endpoint. On Runpod use a current official vLLM worker with /openai/v1/messages; OpenAI-chat-only workers need a compatible worker or a separately verified adapter'
        : needsKey
          ? 'it wants a key (pass key_name)'
          : errorText(ask.body, ask.status)
    return result({ reachable, modelFound, answered: false, toolCalls: 'unknown', ...(listed ? { listed } : {}), ...(needsKey ? { needsKey } : {}), error: `The test message wasn’t answered: ${why}.` })
  }
  mark('text', 'passed', 'A text response was received. This is not a coding-quality benchmark.')

  // 3. A tiny tool call.
  const tool = await call(
    d,
    `${o.baseUrl}/v1/messages`,
    {
      method: 'POST',
      headers: h,
      body: JSON.stringify({
        model: o.model,
        max_tokens: toolBudget,
        output_config: sdkDefaultOutput,
        tools: [{ name: TOOL, description: 'Returns a one-time diagnostic value. Call it when asked to ping.', input_schema: { type: 'object', properties: {}, required: [] } }],
        messages: [{ role: 'user', content: `Call the ${TOOL} tool now. Don't write anything else.` }]
      })
    },
    messageMs
  )
  let toolCalls: CheckResult['toolCalls'] = 'unknown'
  let toolVerification: CheckResult['toolVerification']
  mark('tool-call', 'unable', 'The tool-call check could not complete.')
  if (!('failed' in tool)) {
    if (truncated(tool.body)) mark('tool-call', 'unable', 'The tool check reached its output limit; tool support remains unverified.')
    else if (tool.status >= 200 && tool.status < 300 && replyUsedTool(tool.body, TOOL)) {
      const content = (tool.body as any).content
      const uses = content.filter((c: any) => c?.type === 'tool_use')
      const ping = uses[0]
      if (uses.length === 1 && typeof ping.id === 'string' && ping.id.length > 0 && ping.input && typeof ping.input === 'object' && !Array.isArray(ping.input)) {
        mark('tool-call', 'passed', 'The model produced a valid tool call.')
        const returnedValue = `evani-result-${randomUUID()}`
        // A model must consume a tool result too; naming a tool once isn't an agent loop.
        const roundTrip = await call(d, `${o.baseUrl}/v1/messages`, { method: 'POST', headers: h, body: JSON.stringify({ model: o.model, max_tokens: textBudget, output_config: sdkDefaultOutput,
          tools: [{ name: TOOL, description: 'Returns a one-time diagnostic value.', input_schema: { type: 'object', properties: {} } }],
          messages: [{ role: 'user', content: `Call the ${TOOL} tool now. Don't write anything else.` }, { role: 'assistant', content },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: ping.id, content: returnedValue }, { type: 'text', text: 'The tool finished. Repeat its exact returned value, without explanation or another tool call.' }] }] }) }, messageMs)
        if (!('failed' in roundTrip) && !truncated(roundTrip.body) && roundTrip.status >= 200 && roundTrip.status < 300 && replyText(roundTrip.body)?.trim() === returnedValue && !(roundTrip.body as any)?.content?.some((c: any) => c.type === 'tool_use')) {
          toolCalls = 'ok'; mark('tool-result', 'passed', 'The model consumed the result and completed the round trip.')
          toolVerification = { probe: 'evani-tool-result-v2', baseUrl: o.baseUrl, model: o.model, at: d.now(), challengeHash: capabilityResponseHash(returnedValue), responseHash: capabilityResponseHash(replyText(roundTrip.body)!.trim()) }
        }
        else mark('tool-result', 'failed' in roundTrip || roundTrip.status >= 400 || truncated(roundTrip.body) ? 'unable' : 'failed', 'The tool result was not successfully consumed; a timeout or output limit is inconclusive.')
      }
      else mark('tool-call', 'failed', 'The response did not contain one valid tool call.')
    }
    else if (noToolSupport(tool.status, errorText(tool.body, tool.status))) { toolCalls = 'no'; mark('tool-call', 'failed', 'The server reported that tool calls are unsupported.') }
    else if (tool.status >= 200 && tool.status < 300) mark('tool-call', 'failed', 'The model answered without the requested tool call.')
  }
  let images: CheckResult['images'] = 'not-tested', imageVerification: CheckResult['imageVerification']
  if (o.images) {
    const challenge = imageCapabilityChallenge()
    const vision = await call(d, `${o.baseUrl}/v1/messages`, { method: 'POST', headers: h, body: JSON.stringify({ model: o.model, max_tokens: textBudget, output_config: sdkDefaultOutput, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: challenge.png.toString('base64') } }, { type: 'text', text: challenge.prompt }] }] }) }, messageMs)
    const answer = !('failed' in vision) && vision.status >= 200 && vision.status < 300 ? replyText(vision.body) : null
    if (!('failed' in vision) && !truncated(vision.body) && imageCapabilityAnswer(answer, challenge.expected)) {
      images = 'ok'; imageVerification = { probe: IMAGE_PROBE_VERSION, baseUrl: o.baseUrl, model: o.model, at: d.now(), challengeHash: challenge.hash, responseHash: capabilityResponseHash(answer!) }
      mark('images', 'passed', 'The model read a fresh synthetic image correctly; no user image was sent.')
    } else { images = 'no'; mark('images', 'failed' in vision || vision.status >= 400 || truncated(vision.body) ? 'unable' : 'failed', 'Image understanding was not verified. Image support remains off.') }
  }
  // 4. The context the server really gives the model (the model is loaded by now), against what the tool set needs.
  const context = runpod ? null : await readServerContext(d, o.baseUrl, o.model, h)
  const contextWarning = context?.tokens ? localContextWarning(context.tokens, true) : o.contextTokens && !context?.tokens ? localContextWarning(o.contextTokens) : undefined
  if (context?.tokens) {
    const declared = o.contextTokens && o.contextTokens !== context.tokens ? ` You entered ${Math.round(o.contextTokens / 1000)}k; the measured figure is used.` : ''
    mark('context', contextWarning ? 'failed' : 'passed', `Measured: the server runs this model with a context of ${context.tokens.toLocaleString('en-US')} tokens${context.max && context.max > context.tokens ? ` (the model itself supports up to ${context.max.toLocaleString('en-US')})` : ''}.${declared}${contextWarning ? ` ${contextWarning}` : ''}`)
  } else if (context?.max) mark('context', 'unable', `The model supports up to ${context.max.toLocaleString('en-US')} tokens, but the context the server actually uses could not be read. Servers often start smaller (Ollama: set OLLAMA_CONTEXT_LENGTH).`)
  else if (contextWarning) mark('context', 'failed', `The entered context limit is a declaration, not a measured capacity. ${contextWarning}`)
  return result({ reachable, modelFound, answered: true, toolCalls, ...(toolVerification ? { toolVerification } : {}), images, ...(imageVerification ? { imageVerification } : {}), ...(listed ? { listed } : {}), ...(/^ok[.!]?$/i.test(text) ? { sample: 'OK' } : {}), ...(context?.tokens ? { contextTokens: context.tokens } : {}), ...(contextWarning ? { contextWarning } : {}) })
}

// The context window a server really runs a model with, as far as the server will say. Ollama: /api/ps (the loaded
// model's context_length), else /api/show (a num_ctx in the model's settings; its own maximum is only a ceiling).
// LM Studio: /api/v0/models (loaded_context_length). Any other server just doesn't answer. Never throws.
export async function readServerContext(d: CheckDeps, baseUrl: string, model: string, h: Record<string, string>): Promise<{ tokens?: number; max?: number } | null> {
  const ms = 5_000
  const whole = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 256 ? Math.floor(v) : undefined)
  const is = (...names: unknown[]) => names.some((n) => typeof n === 'string' && modelListed([n], model))
  try {
    const ps = await call(d, `${baseUrl}/api/ps`, { method: 'GET', headers: h }, ms)
    if (!('failed' in ps) && ps.status === 200) {
      const row = ((ps.body as any)?.models as any[] | undefined)?.find((m) => is(m?.name, m?.model))
      const tokens = whole(row?.context_length)
      if (tokens) return { tokens }
    }
    const show = await call(d, `${baseUrl}/api/show`, { method: 'POST', headers: h, body: JSON.stringify({ model, name: model }) }, ms)
    if (!('failed' in show) && show.status === 200) {
      const b = show.body as any
      const set = typeof b?.parameters === 'string' ? /^\s*num_ctx\s+(\d+)/m.exec(b.parameters) : null
      const info = b?.model_info && typeof b.model_info === 'object' ? Object.entries(b.model_info).find(([k]) => /\.context_length$/.test(k))?.[1] : undefined
      const tokens = whole(set ? Number(set[1]) : undefined), max = whole(info)
      if (tokens || max) return { ...(tokens ? { tokens } : {}), ...(max ? { max } : {}) }
    }
    const lm = await call(d, `${baseUrl.replace(/\/v1$/, '')}/api/v0/models`, { method: 'GET', headers: h }, ms)
    if (!('failed' in lm) && lm.status === 200) {
      const row = ((lm.body as any)?.data as any[] | undefined)?.find((m) => is(m?.id))
      const tokens = row?.state === 'loaded' ? whole(row?.loaded_context_length) : undefined, max = whole(row?.max_context_length)
      if (tokens || max) return { ...(tokens ? { tokens } : {}), ...(max ? { max } : {}) }
    }
  } catch { /* the figure is optional */ }
  return null
}

// What worked, in plain words (the tool's answer and the provider's last test).
export function checkMessage(o: { baseUrl: string; model: string }, r: Omit<CheckResult, 'at' | 'message'>): string {
  const lines = [
    `Reachable: ${r.reachable ? `yes (${o.baseUrl})` : 'no'}`,
    r.reachable
      ? `Model found: ${r.modelFound === true ? `yes (${o.model})` : r.modelFound === false ? `no, ${o.model} isn’t there${r.listed?.length ? `. It has: ${r.listed.slice(0, 20).join(', ')}` : ''}` : 'the server doesn’t list its models'}`
      : '',
    r.reachable && r.modelFound !== false ? `Test message: ${r.answered ? `answered${r.sample ? ` (“${r.sample}”)` : ''}` : 'not answered'}` : '',
    r.answered
      ? `Tool calls: ${r.toolCalls === 'ok' ? 'OK, it can run agent work' : r.toolCalls === 'no' ? 'not supported, so it is chat only and can’t run Evani.App’s agents' : 'not confirmed (it answered without calling the test tool); it may struggle with agent work'}`
      : '',
    r.images === 'ok' ? 'Image understanding: verified using a fresh synthetic image.' : r.images === 'no' ? 'Image understanding: not verified; image support remains off.' : '',
    r.contextTokens ? `Context: ${Math.round(r.contextTokens / 1000)}k tokens (measured on the server).` : '',
    r.contextWarning ? `Warning: ${r.contextWarning}` : '',
    r.error ?? ''
  ]
  return lines.filter(Boolean).join('\n')
}

// The capability flags to save: the test's answer when it gave one, else what was said.
export function capsFrom(check: Pick<CheckResult, 'toolCalls' | 'toolVerification' | 'images' | 'imageVerification'> & Partial<Pick<CheckResult, 'contextTokens'>> | undefined, given: { tools?: boolean; images?: boolean; contextTokens?: number }): ModelProviderCaps {
  const toolVerification = check?.toolCalls === 'ok' ? check.toolVerification : undefined
  // The figure the server reported wins over the one typed in (an entered 128k that the server runs at 4k is 4k).
  if (check?.contextTokens) given = { ...given, contextTokens: check.contextTokens }
  const tools = toolVerification ? true : check?.toolCalls === 'no' || given.tools === false ? false : null
  const imageVerification = given.images && check?.images === 'ok' ? check.imageVerification : undefined
  return { tools, ...(toolVerification ? { toolVerification } : {}), images: !!imageVerification, ...(imageVerification ? { imageVerification } : {}), ...(given.contextTokens ? { contextTokens: given.contextTokens } : {}) }
}

export { providerWarning }
