// Model providers of your own (src/shared/modelProviders.ts): the saved list wired to Electron
// (safeStorage for keys, the user's data folder), the model_provider_* tools' work
// (modelProviderTool.ts), and the chat header's "Run this project on <your own model>".
//
//   The list   %APPDATA%\Evani.App\model-providers.json and model-providers-keys.bin
//              (modelProvidersCore.ts). Updates never write there; agents can't read or
//              change them (dataGuardCore.ts PRIVATE_ITEMS).
//   Keys       never in the chat or a tool's arguments: model_provider_add names a key in the
//              user's keys folder (key_name), keyFolderGate.ts asks the user on its key card,
//              and the key is saved encrypted under the provider's id. Masked everywhere.
//   The chat   Project.chatProvider: the whole orchestrator session (and the workers inside it)
//              talks to the provider (orchestrator.ts orchestratorOptions). Switching to or from
//              a provider starts a fresh conversation (Claude's thinking signatures don't carry
//              across), the old one stays in Transcript.
//   Workers    Project.workerAccount = the provider's id: each worker in a Claude Code session
//              of its own pointed at it (workerAccount.ts).

import { BrowserWindow, app, safeStorage } from 'electron'
import fs from 'node:fs'
import { bareCloudChatProvider, releaseBareCloudChat, migrateChatOrchestrator, rememberChatOrchestrator, resolveOrchestrator } from '../shared/accountOrchestrator'
import { providerModelGroups } from '../shared/providerModelSettings'
import { isRunpodEndpoint, sameProviderEndpoint } from '../shared/providerEndpoint'
import type { ModelConnectionInput, ModelConnectionResult } from '../shared/modelSetup'
import { firstRunFactsChanged } from './firstRun'
import { evaniCloudConnections } from './evaniCloudConnection'
import { capabilityLine } from '../shared/cloudMediaCapabilities'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AppState } from '../shared/types'
import {
  badgeOf,
  findProvider,
  parseAddArgs,
  parseRemoveArgs,
  providerModelFor,
  providerSessionEnv,
  providerUnusable,
  providerCapabilities,
  providerView,
  providerWarning,
  removeCardText,
  type ModelProvider,
  type ModelProviderView
} from '../shared/modelProviders'
import { policyFromMarkdown, renderPolicy, type UsagePolicy } from '../shared/usagePolicy'
import { capsFrom, checkProvider, createModelProviderStore, type ModelProviderStore } from './modelProvidersCore'
import { asServerAddress, checkAddress, routeProviderEnv } from './formatBridgeRoute'
import { setModelProviderDesk, MODEL_PROVIDER_TOOL_NAMES, type ProviderSession, type ToolResult } from './modelProviderTool'
import { keyGetFor } from './keyFolderGate'
import { patternsFor, setRedactionSecrets } from './secretRedact'
import { findProject, getState, setProjectSession, updateState } from './store'
import { getActivity } from './activity'
import { currentToggles, accountModelToggles, modelAllowed } from '../shared/modelToggles'
import * as chat from './chat'
// Stage 6 T5 (MODELS-049): a model below the orchestrator's bar can help but can't run a project.
import { orchestratorUnfitWhy } from './orchestratorDirectCore'
import { directOn } from './orchestratorDirectMode'

const log = (line: string) => console.log(`[model providers] ${line}`)

let store: ModelProviderStore | null = null

function theStore(): ModelProviderStore {
  if (!store) {
    store = createModelProviderStore({
      dataDir: app.getPath('userData'),
      canEncrypt: () => safeStorage.isEncryptionAvailable(),
      encrypt: (t) => safeStorage.encryptString(t),
      decrypt: (b) => safeStorage.decryptString(b),
      newId: () => randomUUID().replace(/-/g, ''),
      now: Date.now
    })
    refreshMasks()
  }
  return store
}

// The same store for the local generators (localGenerators.ts): they share model-providers.json.
export const modelProviderStore = (): ModelProviderStore => theStore()

// Every saved key is masked wherever Evani.App shows text (secretRedact.ts).
function refreshMasks(): void {
  try {
    setRedactionSecrets((store?.secretValues() ?? []).flatMap((v) => patternsFor(v)), 'modelProviders')
  } catch (e) {
    log(`couldn't set the masks: ${(e as Error).message}`)
  }
}

function broadcast(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send(channel, ...args)
}

export function listModelProviders(): ModelProviderView[] {
  return [...theStore().list().map(providerView), ...(evaniCloudConnections()?.views() ?? [])]
}

export function refreshModelProviderList(): void {
  theStore().reload()
  changed()
}

function changed(): void {
  releaseBareCloudChats()
  broadcast('modelProviders:changed', listModelProviders())
  firstRunFactsChanged()
}

// What a new project inherits from "use for new projects". The Evani Cloud account alone
// names no model (Cloud has no account-wide starting model), so it is not inherited: the
// new project runs on its Claude account, as its "Run this project on" shows.
export function newProjectChat(settings: { newProjectProvider?: string }): { chatProvider?: string } {
  const id = settings.newProjectProvider
  if (!id) return {}
  const views = listModelProviders()
  if (bareCloudChatProvider({ chatProvider: id }, views)) return {}
  if (evaniCloudConnections()?.has(id) && !views.some(v => v.id === id || v.aliases?.includes(id))) return {}
  return { chatProvider: id }
}

// A project left on the bare Evani Cloud account (no Cloud model chosen; see
// shared/accountOrchestrator.ts bareCloudChatProvider) goes back to its own Claude account,
// which is what "Run this project on" already shows. Only the saved routing is corrected;
// a chat that is running is left alone. Runs when providers change and before a chat opens or sends.
const liveChat = (id: string) => { const st = chat.chatStatus(id); return st.connected || st.busy || st.starting || st.compacting }
export function releaseBareCloudChats(projectId?: string): void {
  const views = evaniCloudConnections()?.views() ?? []
  if (!views.length) return
  const bare = getState().projects.filter(p => (!projectId || p.id === projectId) && bareCloudChatProvider(p, views) && !liveChat(p.id))
  if (!bare.length) return
  const ids = new Set(bare.map(p => p.id))
  updateState(s => {
    for (const p of s.projects) if (ids.has(p.id)) releaseBareCloudChat(p, views, randomUUID)
  })
  for (const p of bare) log(`${p.name}: no Evani Cloud model was chosen, so its chat runs on its Claude account`)
  broadcast('state:changed')
}

// Direct user form: credentials never pass through an LLM or the tool schema.
// An API-only first run must be able to connect before any orchestrator exists.
const connecting = new Set<string>()
export async function connectModelProvider(input: ModelConnectionInput): Promise<ModelConnectionResult> {
  const parsed = parseAddArgs({ name: input?.name, base_url: input?.baseUrl, model: input?.model, images: input?.images, context_tokens: input?.contextTokens })
  if (!parsed.ok) return { ok: false, message: parsed.error }
  const a = parsed.value
  const key = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (key.length > 4096 || /[\r\n\0]/.test(key)) return { ok: false, message: 'The credential format is invalid.' }
  if (key && !a.baseUrl.startsWith('https:') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(a.baseUrl).hostname)) return { ok: false, message: 'Use HTTPS before sending a credential to a remote model.' }
  const stamp = JSON.stringify([a.baseUrl, a.model])
  if (connecting.has(stamp)) return { ok: false, message: 'This model is already being checked. Wait for that check.' }
  connecting.add(stamp)
  const mask = `model-setup-${randomUUID()}`
  if (key) setRedactionSecrets(patternsFor(key), mask)
  let checked: Pick<ModelConnectionResult, 'checks' | 'capabilities'> = {}
  try {
    const s = theStore(), prior = s.list().find(p => sameProviderEndpoint(p.baseUrl, a.baseUrl))
    const useKey = key || (prior ? s.key(prior.id) : undefined)
    if (prior?.keyRef && !useKey) return { ok: false, message: 'The existing credential could not be read; it has not been removed or replaced.' }
    const check = await checkProvider({ baseUrl: a.baseUrl, model: a.model, key: useKey, images: a.images, contextTokens: a.contextTokens }, { fetch, now: Date.now })
    checked = { checks: check.checks, capabilities: { text: check.answered, tools: check.toolCalls === 'ok', images: check.images === 'ok', contextVerified: !!check.contextTokens } }
    if (!check.answered || check.modelFound === false || check.toolCalls !== 'ok' || (a.images && check.images !== 'ok')) return { ok: false, ...checked, message: check.message + '\nAgent work requires a completed tool-call round trip; requested image support must also pass. Nothing was saved.' }
    const { provider } = s.save({ name: a.name, baseUrl: a.baseUrl, model: a.model, caps: capsFrom(check, a), check, ...(key ? { key } : {}) })
    if (input.useForNewProjects) updateState(state => {
      state.settings.newProjectProvider = provider.id
      // Bind only an unused assistant. Existing chats keep their selected engine and account.
      const assistant = state.projects.find(p => p.id === 'tess')
      if (assistant && !assistant.sessionId && !assistant.chatAccount && !assistant.chatProvider && !chat.chatStatus(assistant.id).open) {
        assistant.chatProvider = provider.id; assistant.chatProviderModel = a.model; rememberChatOrchestrator(assistant, a.model)
      }
    })
    refreshMasks(); changed()
    return { ok: true, ...checked, providerId: provider.id, message: `${provider.name} connected. Messages and tool-result round trip passed.${a.images ? ' Image understanding passed.' : ''} No Claude or OpenAI sign-in is required.` }
  } catch { return { ok: false, ...checked, message: 'The connection could not be saved. Check encrypted storage and the endpoint; existing connections were preserved.' } }
  finally { connecting.delete(stamp); setRedactionSecrets([], mask) }
}

export async function connectEvaniCloudModel(modelId: string, useForNewProjects = true): Promise<ModelConnectionResult> {
  try {
    const cloud = evaniCloudConnections()
    if (!cloud) return { ok: false, message: 'Evani Cloud is not ready in this app instance.' }
    const selected = await cloud.select(modelId)
    if (useForNewProjects) updateState(state => {
      state.settings.newProjectProvider = selected.id
      state.settings.accountOrchestrators = { ...state.settings.accountOrchestrators, [JSON.stringify(['custom', selected.id])]: { model: selected.model, userSelected: true } }
      const assistant = state.projects.find(p => p.id === 'tess')
      if (assistant && !assistant.sessionId && !assistant.chatAccount && !assistant.chatProvider && !chat.chatStatus(assistant.id).open) {
        assistant.chatProvider = selected.id; assistant.chatProviderModel = selected.model; rememberChatOrchestrator(assistant, selected.model)
      }
    })
    changed()
    return { ok: true, providerId: selected.id, message: `${selected.name} selected for chat and agents. Your Evani account supplies the model; no Claude or OpenAI login is required.` }
  } catch (e) { return { ok: false, message: e instanceof Error ? e.message : 'Cloud model selection could not be saved.' } }
}
// ---- One session's environment ----

export function providerSession(id: string, model?: string | null): ProviderSession | { error: string } {
  const cloud = evaniCloudConnections()
  if (cloud?.has(id)) return cloud.session(id, model)
  const s = theStore()
  const p = s.get(id)
  if (!p) return { error: 'That model of your own isn’t saved in Evani.App any more.' }
  if (model && !p.models.includes(model)) return { error: `${p.name} does not list that model. Choose a model on this connection.` }
  const why = providerUnusable(p, model || undefined)
  if (why) return { error: `${p.name}: ${why}` }
  if (model && currentToggles().offModels.includes(model)) return { error: `${model} is Off in Settings > Chat & agents > Models.` }
  const m = providerModelFor(p, model)
  if (!m) return { error: 'No models are enabled for this connection. Enable one in Settings > Chat & agents > Models.' }
  const key = p.keyRef ? s.key(id) : undefined
  if (p.keyRef && !key) return { error: `${p.name}’s saved key can’t be read on this computer. Add it again with model_provider_add and key_name.` }
  // Stage 6 T12: a server that speaks only OpenAI's chat format is reached through the format bridge while it is on.
  return { id: p.id, name: p.name, model: m, env: routeProviderEnv(p, providerSessionEnv(p, m, key)) }
}

// ---- The tools' work ----

const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })

// The projects running on a provider, in plain words.
function usersOf(id: string): string[] {
  return getState()
    .projects.filter((p) => p.chatProvider === id || p.workerAccount === id)
    .map((p) => `${p.name} (${p.chatProvider === id ? 'chat and workers' : 'workers only'})`)
}

const toolsWords = (p: Pick<ModelProvider, 'caps'>): string => (p.caps.tools === true ? 'tool calls OK' : p.caps.tools === false ? 'chat only (no tool calls)' : 'tool calls not confirmed')

async function addProvider(projectId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const parsed = parseAddArgs(raw)
  if (!parsed.ok) return reply(parsed.error, true)
  const a = parsed.value
  const s = theStore()
  const damaged = s.damaged()
  if (damaged) return reply(`The saved list of your own models (model-providers.json in Evani.App’s data folder) can’t be read (${damaged}), so nothing was added. Ask the user to fix or move that file.`, true)
  const same = s.list().find((p) => sameProviderEndpoint(p.baseUrl, a.baseUrl))
  let key: string | undefined
  if (a.keyName) {
    const r = await keyGetFor(projectId, a.keyName, signal)
    if (!r.ok) return reply(r.message, true)
    key = r.value.trim()
    if (!key) return reply(`${a.keyName} is empty.`, true)
  }
  // A model added to a provider that already has a key: test with that key.
  const testKey = key ?? (same ? s.key(same.id) : undefined)
  // Stage 6 T12: a server that speaks only OpenAI's chat format is checked (and run) through the format bridge, only while it is
  // on; what the check proves is recorded against the server's own address (never the bridge's).
  const at = await checkAddress(a, same?.id)
  if ('refused' in at) return reply(at.refused, true)
  const check = asServerAddress(await checkProvider({ baseUrl: at.url, model: a.model, images: a.images, contextTokens: a.contextTokens, ...(testKey ? { key: testKey } : {}) }, { fetch, now: Date.now, signal }), at.url, a.baseUrl)
  if (signal?.aborted) return reply('The provider check was cancelled. Nothing was saved.', true)
  if (check.modelFound === false) return reply(`${check.message}\n\nNot saved: use one of the models the server lists.`, true)
  if (!check.answered && !a.saveAnyway) {
    return reply(`${check.message}\n\nNot saved. Fix what’s above and try again${check.needsKey ? ' (with key_name)' : ''}, or pass save_anyway: true to save it anyway (e.g. when the server is off right now).`, true)
  }
  // Its usage policy: given in the call, or read once from a file (never written; Settings can read it again).
  let policy: UsagePolicy | undefined = a.policy
  if (!policy && a.policyFile) {
    if (!path.isAbsolute(a.policyFile)) return reply('Not saved: policy_file must be a full path.', true)
    try {
      policy = policyFromMarkdown(fs.readFileSync(a.policyFile, 'utf8'), { title: a.name, source: a.policyFile, now: Date.now() })
    } catch (e) {
      return reply(`Not saved: couldn’t read policy_file (${(e as Error).message}).`, true)
    }
    if (!policy.canDo.length) return reply('Not saved: policy_file has no "Can do" section, so it says nothing the model is for. Add one, or pass policy instead.', true)
  }
  const caps = capsFrom(check, isRunpodEndpoint(a.baseUrl) ? { ...a, tools: undefined } : a)
  let saved: { provider: ModelProvider; added: boolean }
  try {
    saved = s.save({
      name: a.name,
      baseUrl: a.baseUrl,
      model: a.model,
      caps,
      check: { at: check.at, reachable: check.reachable, modelFound: check.modelFound, answered: check.answered, toolCalls: check.toolCalls, toolVerification: check.toolVerification, images: check.images, imageVerification: check.imageVerification, checks: check.checks, message: check.message },
      ...(key ? { key } : {}),
      ...(policy ? { policy } : {}),
      ...(a.format ? { format: a.format } : {})
    })
  } catch (e) {
    return reply(`${check.message}\n\nNot saved: ${(e as Error).message}`, true)
  }
  refreshMasks()
  changed()
  const p = saved.provider
  log(`${saved.added ? 'added' : 'updated'} ${p.id} (${badgeOf(p)}, ${p.models.length} model${p.models.length === 1 ? '' : 's'}, ${toolsWords(p)})`)
  const lines = [
    check.message,
    '',
    saved.added
      ? `Saved as "${p.name}" (id ${p.id}, ${badgeOf(p)}).`
      : `Added ${a.model} to "${p.name}" (id ${p.id}); its models are now: ${p.models.join(', ')}.`,
    providerUnusable(p, a.model)
      ? 'Saved as unavailable for agent work. Re-test this exact connection successfully before selecting it for chat or workers.'
      : 'It is now in the chat header’s "Run this project on" menu (a Local or Custom badge): the user can choose "Run chat and workers here" or "Run only workers here".',
    providerWarning(p) ?? '',
    p.policy
      ? `Its usage policy (a worker asked for something it is not for is refused; an unclear job waits for the user’s OK):\n${renderPolicy(p.policy)}`
      : 'It has no usage policy yet, so a worker on it waits for the user’s OK first (pass policy or policy_file, or add one in Settings › Accounts › Local models and tools).',
    p.keyRef ? 'Its key is saved encrypted in Evani.App; it is never shown.' : ''
  ]
  return reply(lines.filter((l, i) => l || i === 1).join('\n'))
}

async function listText(): Promise<ToolResult> {
  const s = theStore()
  const damaged = s.damaged()
  if (damaged) return reply(`The saved list of your own models can’t be read (${damaged}).`, true)
  const list = s.list()
  const { getClient } = await import('./evaniPlatform')
  const cloud = await getClient().cloudStatus()
  const cloudText = '\n\nEvani Cloud (customer Evani credits; no upstream accounts/keys):\n' +
    cloud.service.message + '\n' + cloud.models.map(m => { const accepts = capabilityLine(m.id); return `${m.label} (${m.id}): ${m.role}; ${m.capabilities.join(', ')}; ${m.state}${m.reason ? ` — ${m.reason}` : ''}${accepts ? `; ${accepts}` : ''}` }).join('\n')
  const indent = (t: string) => t.replace(/\n/g, '\n    ')
  const gens = s.generators().map((g) => `- ${g.name} (id ${g.id}, a local ${g.kind} tool in ${g.root}) · ${g.enabled ? 'offered to helpers' : 'switched off'}\n  usage policy: ${indent(renderPolicy(g.policy))}`)
  const genText = gens.length ? `\n\nLocal tools on this PC (Settings › Accounts › Local models and tools):\n${gens.join('\n')}` : ''
  if (!list.length) return reply(`No models of the user’s own yet. Add one with model_provider_add (e.g. base_url http://localhost:11434 for Ollama).${genText}${cloudText}`)
  const lines = list.map((p) => {
    const users = usersOf(p.id)
    return [
      `- ${p.name} (id ${p.id}, ${badgeOf(p)}) at ${p.baseUrl}`,
      `  models: ${p.models.join(', ')} · ${toolsWords(p)}${p.caps.contextTokens ? ` · ${Math.round(p.caps.contextTokens / 1000)}k context` : ''}${p.caps.images ? ' · takes pictures' : ''} · ${p.keyRef ? `key saved${p.keyHint ? ` (…${p.keyHint})` : ''}` : 'no key'}`,
      p.check ? `  last test ${new Date(p.check.at).toISOString().slice(0, 16).replace('T', ' ')}: ${p.check.message.replace(/\n/g, '; ')}` : '',
      `  used by: ${users.length ? users.join(', ') : 'no project'}`,
      `  usage policy: ${indent(renderPolicy(p.policy))}`
    ]
      .filter(Boolean)
      .join('\n')
  })
  return reply(`The user’s own models (keys never shown):\n${lines.join('\n')}${genText}${cloudText}`)
}

async function removeProvider(projectId: string, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const parsed = parseRemoveArgs(raw)
  if (!parsed.ok) return reply(parsed.error, true)
  const s = theStore()
  const p = findProvider(s.list(), parsed.value.provider)
  if (!p) return reply(`There is no model of the user’s own called "${parsed.value.provider}". model_provider_list shows them.`, true)
  const users = usersOf(p.id)
  const card = removeCardText(p, users)
  const ok = await chat.askInChat(projectId, card.label, card.detail, `mcp__vibedeck__${MODEL_PROVIDER_TOOL_NAMES.remove}`, signal, card.raw)
  if (!ok) return reply(`Not removed: the user didn’t confirm. "${p.name}" is still there.`)
  try {
    s.remove(p.id)
  } catch (e) {
    return reply(`Not removed: ${(e as Error).message}`, true)
  }
  refreshMasks()
  // Projects on it go back to Claude: workers at once, a chat with a fresh conversation.
  const chats = getState()
    .projects.filter((x) => x.chatProvider === p.id)
    .map((x) => x.id)
  updateState((st) => {
    for (const x of st.projects) {
      if (x.workerAccount === p.id) {
        delete x.workerAccount
        delete x.workerModel
      }
      if (x.chatProvider === p.id) {
        delete x.chatProvider
        delete x.chatProviderModel
      }
    }
  })
  for (const id of chats) void freshConversation(id, `“${p.name}” was removed, so this project’s chat is back on Claude. A fresh conversation started; the earlier one is still in Transcript.`)
  broadcast('state:changed')
  changed()
  log(`removed ${p.id}`)
  return reply(`Removed "${p.name}".${users.length ? ` These projects are back on Claude: ${users.join(', ')}.` : ''}`)
}

// ---- A fresh conversation when the chat moves to or from a provider ----

// Projects whose chat moves once its current turn has ended (it was mid-turn).
const freshAfterTurn = new Map<string, string>()

async function freshConversation(projectId: string, note: string): Promise<void> {
  const st = chat.chatStatus(projectId)
  if (st.busy || st.compacting) {
    freshAfterTurn.set(projectId, note)
    return
  }
  freshAfterTurn.delete(projectId)
  const wasOpen = st.open
  // Stopped and forgotten first, so the old session can't save its id back (activity.ts).
  chat.forgetChat(projectId)
  setProjectSession(projectId, randomUUID())
  broadcast('state:changed')
  if (!wasOpen) return
  try {
    await chat.openChat(findProject(projectId))
    chat.postNotice(projectId, note)
  } catch (e) {
    log(`couldn't reopen ${projectId}'s chat: ${(e as Error).message}`)
  }
}

// "Run this project on <your own model>" (chat and workers), or back on Claude (null).
export async function setChatProvider(projectId: string, providerId: string | null, model?: string | null): Promise<AppState> {
  const project = findProject(projectId)
  const next = { ...project }
  migrateChatOrchestrator(next)
  delete next.chatAccount
  delete next.chatProvider
  delete next.chatProviderModel
  let target: ModelProvider | undefined
  if (providerId) {
    const cloud = evaniCloudConnections()
    if (cloud?.has(providerId)) await cloud.prepare(providerId, model)
    target = theStore().get(providerId) ?? cloud?.viewFor(providerId)
    if (!target) throw new Error('That model of your own isn’t saved in Evani.App any more.')
    const why = providerUnusable(target, model || undefined)
    if (why) throw new Error(`${target.name} can’t run this project: ${why}`)
    if (model && !modelAllowed(model, true, accountModelToggles(currentToggles(), (target as ModelProviderView).modelModes, (target as ModelProviderView).disabledModelEfforts))) throw new Error('That model is switched off in Settings > Chat & agents > Models.')
    next.chatProvider = target.id
    next.chatProviderModel = model || undefined
    next.chatModelUserSelected = !!model
    if (model) rememberChatOrchestrator(next, model)
    const selected = resolveOrchestrator(getState().settings, next, providerModelGroups({ source: 'builtin', models: [] }, [], [], listModelProviders()))
    const sess = providerSession(providerId, selected.model)
    if ('error' in sess) throw new Error(sess.error)
    // Stage 6 T5: the chat is the project's orchestrator; a model that can't hold its tools is offered for helpers only.
    const unfit = directOn() ? orchestratorUnfitWhy(`${target.name} (${selected.model})`, providerCapabilities(target, selected.model)) : null
    if (unfit) throw new Error(unfit)
    next.chatProviderModel = selected.model
  }
  if ((project.chatProvider ?? null) === providerId) return model && providerId ? setChatProviderModel(projectId, model) : getState()
  const status = chat.chatStatus(projectId)
  const working = getActivity(projectId).runs.filter((r) => !r.endedAt).length
  if (status.busy || status.compacting || working) {
    const what = [status.busy || status.compacting ? 'the orchestrator is working' : '', working ? `${working} agent${working > 1 ? 's are' : ' is'} running` : ''].filter(Boolean).join(' and ')
    throw new Error(`Not switched: ${what}. Wait until it’s done, then switch.`)
  }
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    migrateChatOrchestrator(p)
    const oldChatAccount = p.chatAccount
    delete p.chatAccount
    if (target) {
      p.chatProvider = target.id
      p.chatProviderModel = next.chatProviderModel
      p.chatModelUserSelected = !!model
      if (model) rememberChatOrchestrator(p, model)
      delete p.retainedChatModel
      // Its workers run there too (inside the chat's session).
      if (p.workerAccount === target.id || (oldChatAccount && p.workerAccount === oldChatAccount && !p.workerModelUserSelected)) {
        delete p.workerAccount
        delete p.workerModel
      }
    } else {
      delete p.chatProvider
      delete p.chatProviderModel
      p.chatModelUserSelected = false
    }
  })
  log(`${project.name}: chat ${target ? `runs on ${target.id}` : 'back on Claude'}`)
  const live = findProject(projectId)
  await freshConversation(
    projectId,
    target
      ? `This project’s chat and its workers now run on ${target.name} (${providerModelFor(target, live.chatProviderModel)}), a model of your own. A fresh conversation started; the earlier one is still in Transcript.`
      : 'This project’s chat is back on Claude. A fresh conversation started; the earlier one is still in Transcript.'
  )
  return getState()
}

// The provider model the chat uses (the chat box's model choice). It applies when the chat next starts:
// now when it's idle (the same conversation carries on), else after this turn.
export async function setChatProviderModel(projectId: string, model: string | null): Promise<AppState> {
  const project = findProject(projectId)
  const cloud = evaniCloudConnections()
  if (project.chatProvider && cloud?.has(project.chatProvider)) await cloud.prepare(project.chatProvider, model)
  const p = project.chatProvider ? theStore().get(project.chatProvider) ?? cloud?.viewFor(project.chatProvider) : undefined
  if (!p) throw new Error('This project’s chat runs on Claude: choose a model of your own for it first.')
  const m = model ? p.models.find((x) => x === model) : p.models[0]
  if (!m) throw new Error(`${p.name} doesn’t have ${model}. Add it with model_provider_add first.`)
  if (!('modelModes' in p) && currentToggles().offModels.includes(m)) throw new Error('That model is switched off in Settings > Chat & agents > Models.')
  const why = providerUnusable(p, m)
  if (why) throw new Error(why)
  const unfit = directOn() ? orchestratorUnfitWhy(`${p.name} (${m})`, providerCapabilities(p, m)) : null
  if (unfit) throw new Error(unfit)
  if (project.chatProviderModel === m && project.chatModelUserSelected) return getState()
  updateState((s) => {
    const x = s.projects.find((y) => y.id === projectId)
    if (!x) return
    x.chatProvider = p.id
    x.chatProviderModel = m
    rememberChatOrchestrator(x, m)
  })
  const st = chat.chatStatus(projectId)
  if (st.connected && !st.busy && !st.compacting) {
    await chat.restartChat(findProject(projectId))
    chat.postNotice(projectId, `The chat now uses ${m} on ${p.name}.`)
  } else if (st.connected) chat.postNotice(projectId, `The chat switches to ${m} on ${p.name} when it next starts.`)
  return getState()
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerModelProviders(handle: Handle): void {
  setModelProviderDesk({
    add: addProvider,
    list: listText,
    remove: removeProvider,
    session: providerSession,
    views: listModelProviders
  })
  // A chat that was mid-turn when its provider was removed: it moves once the turn ends.
  chat.onTurnEnd((projectId) => {
    const note = freshAfterTurn.get(projectId)
    if (note) setTimeout(() => void freshConversation(projectId, note), 0)
  })
  handle('modelProviders:list', () => listModelProviders())
  handle('modelProviders:connect', (input: ModelConnectionInput) => connectModelProvider(input))
  handle('project:setChatProvider', (projectId: string, providerId: string | null, model?: string | null) =>
    setChatProvider(String(projectId), providerId ? String(providerId) : null, model ? String(model) : null)
  )
  handle('project:setChatProviderModel', (projectId: string, model: string | null) => setChatProviderModel(String(projectId), model ? String(model) : null))
  // Load the list once Electron is ready (safeStorage), so its keys are masked from the start.
  app
    .whenReady()
    .then(() => theStore())
    .catch(() => {})
}
