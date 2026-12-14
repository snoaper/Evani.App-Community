// The chat's model picker: which models Claude Code offers this account and the effort levels each
// takes (the Agent SDK's supportedModels(), asked the same way as the prompt engineer's list:
// promptEngineerModels.ts). The last good answer is saved in userData/model-catalog.json, so the
// picker has it at start-up without asking; Settings > Chat & agents > Refresh models asks again.
// The logic (merge, fallback, keep-the-old-list-on-error) is modelCatalogCore.ts and
// src/shared/modelCatalog.ts.
//
// Test copies (headless) have no Claude: they read the made-up answer from the file named by
// VIBEDECK_MODELS_TEST ({ rows: [...] } or { fail: "message" }, read on every ask; scripts/models-ui-check.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { app, type WebContents } from 'electron'
import { createCatalog, type RefreshResult } from './modelCatalogCore'
import { askSupportedModelRows } from './promptEngineerModels'
import { headless } from './health'
import { getState, updateState } from './store'
import { modelSwitchNote } from '../shared/cacheAware'
import { DEFAULT_CHAT_MODEL, EFFORT_ORDER, clampEffort, effortsFor, findModel, type CatalogList, type Selection } from '../shared/modelCatalog'
import { allowedModelEffort, cleanToggles, enforceChoice, requireModelAllowed, fallbackEffort, installModelToggles, resolveChoice, resolveToggledSelection, setEffortToggle, setModelToggle, togglesOf, type Choice, type ModelToggles } from '../shared/modelToggles'
import type { ChatEffort } from '../shared/types'
import { rememberChatOrchestrator, resolveOrchestrator } from '../shared/accountOrchestrator'
import type { ProviderModelGroup } from '../shared/providerModelSettings'

// Registered by providerModelSettings. Hoisted storage survives registration through
// the startup import cycle, without introducing catalog -> accounts -> chat -> catalog.
var orchestratorGroups: (() => ProviderModelGroup[]) | undefined
export function setOrchestratorGroups(read: () => ProviderModelGroup[]): void { orchestratorGroups = read }

const cacheFile = () => path.join(app.getPath('userData'), 'model-catalog.json')

let ui: WebContents | null = null
export function setModelCatalogUi(webContents: WebContents): void {
  ui = webContents
}

async function ask(): Promise<unknown[]> {
  if (headless) {
    const stub = process.env.VIBEDECK_MODELS_TEST
    if (!stub) throw new Error('Claude Code is off in this test copy')
    const made = JSON.parse(fs.readFileSync(stub, 'utf8')) as { rows?: unknown[]; fail?: string; delayMs?: number }
    if (made.delayMs) await new Promise((r) => setTimeout(r, made.delayMs))
    if (made.fail) throw new Error(made.fail)
    return made.rows ?? []
  }
  return askSupportedModelRows()
}

const catalog = createCatalog({
  read: () => JSON.parse(fs.readFileSync(cacheFile(), 'utf8')),
  write: (data) => {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true })
    fs.writeFileSync(cacheFile(), JSON.stringify(data))
  },
  ask,
  now: Date.now,
  changed: (list) => {
    if (ui && !ui.isDestroyed()) ui.send('models:changed', list)
  }
})

export const getCatalog = (): CatalogList => catalog.get()
export const refreshCatalog = (): Promise<RefreshResult> => catalog.refresh()

// Settings > Models' on/off switches (src/shared/modelToggles.ts), read live: every session start
// in the main process (orchestrator, workers, researcher, reviewer, EVANI AI, web chats) maps a
// switched-off model or effort through them, so a change applies to the next session or turn.
installModelToggles({ list: () => catalog.get(), toggles: () => cleanModelToggles(getState().settings) })

// What the next orchestrator session runs on: the saved model (the default if it's gone), and its
// effort (none for a model that takes none), with switched-off ones mapped to the nearest that's on.
// `note`: say so in the chat when the saved model is gone or switched off.
export function chatSelection(projectId?: string): Selection {
  const s = getState().settings
  const project = getState().projects.find((p) => p.id === projectId)
  const route = resolveOrchestrator(s, project, orchestratorGroups?.() || [])
  return { model: route.model, effort: route.effort as ChatEffort | undefined, note: route.note, shownModel: route.model, gone: false }
}

// An effort picked for the chat: itself, or the nearest that's on for the chat's model.
export function allowedChatEffort(effort: ChatEffort, projectId?: string): ChatEffort {
  const state = getState()
  const project = state.projects.find(p => p.id === projectId)
  const route = resolveOrchestrator(state.settings, project, orchestratorGroups?.() || [], { effort })
  return route.effort as ChatEffort | undefined ?? effort
}

// For sessions that stay on the default model (web chats): the saved effort, as far as that model
// takes it and it's switched on (the default model itself may be switched off: webChatChoice).
export function defaultModelEffort(wanted: ChatEffort): ChatEffort | undefined {
  return webChatChoice(wanted).effort
}

// A web chat's model and effort: the default model at the saved effort, with switched-off ones mapped.
export function webChatChoice(wanted: ChatEffort): Choice {
  const efforts = effortsFor(catalog.get(), DEFAULT_CHAT_MODEL)
  // Not in the list (it changed): what it has always got, but never "max" unasked.
  const effort = !efforts.length ? (wanted === 'max' ? 'xhigh' : wanted) : clampEffort(efforts, wanted)
  const choice = enforceChoice(DEFAULT_CHAT_MODEL, effort)
  if (!choice.model) throw new Error('No models are enabled for this connection. Enable one in Settings > Chat & agents > Models.')
  return choice
}

// A changed set of switches, kept to "at least one model and one effort on" (the Settings box
// already stops the last one; this catches a list that changed under the saved switches).
export function cleanModelToggles(settings: Parameters<typeof togglesOf>[0]): ModelToggles {
  return cleanToggles(catalog.get(), togglesOf(settings))
}

// The chat's running session, from chat.ts (passed in: chat.ts reaches this file through orchestrator.ts).
export interface ChatSwitch {
  setChatModel(projectId: string, model: string): Promise<'same' | 'now' | 'later'>
  setEffort(projectId: string, effort: ChatEffort): Promise<void>
  postNotice(projectId: string, text: string, tone?: 'info' | 'error'): void
}

export async function chooseChatModel(id: string, model: string, chat: ChatSwitch) {
  // A model picked in the composer: saved for every project (like the effort), and the project's
  // running chat switches to it (at the end of the reply it is writing). A model the new one
  // doesn't take the effort of gets the nearest effort it does.
    const asked = findModel(catalog.get(), String(model))
    if (!asked) {
      chat.postNotice(id, 'That model isn’t offered any more. Refresh the models in Settings > Chat & agents.', 'error')
      return { state: getState() }
    }
    const settings = getState().settings
    // Switched off in Settings > Models (the picker doesn't offer it; this is the guard): the nearest that's on.
    const toggles = cleanModelToggles(settings)
    requireModelAllowed(asked.id, true)
    const choice = resolveChoice(catalog.get(), toggles, { model: asked.id, effort: settings.orchestratorEffort })
    if (!choice.model) throw new Error('No models are enabled for this connection.')
    const wanted = findModel(catalog.get(), choice.model) ?? asked
    if (choice.model !== asked.id && choice.note) chat.postNotice(id, choice.note)
    const project = getState().projects.find(p => p.id === id)
    const next = project ? { ...project, chatOrchestrators: project.chatOrchestrators ? { ...project.chatOrchestrators } : undefined } : undefined
    if (next) rememberChatOrchestrator(next, wanted.id)
    const effort = next ? resolveOrchestrator(settings, next, orchestratorGroups?.() || []).effort
      : allowedModelEffort(wanted, settings.orchestratorEffort, toggles)
    const state = updateState((s) => {
      const p = s.projects.find((p) => p.id === id)
      if (p) { p.chatModel = wanted.id; rememberChatOrchestrator(p, wanted.id) }
      for (const p of s.projects) delete p.retainedChatModel
    })
    let note: string | undefined
    try {
      const when = await chat.setChatModel(id, wanted.id)
      if (when !== 'same') note = modelSwitchNote(when)
      if (effort) await chat.setEffort(id, effort as ChatEffort)
    } catch (e) {
      // The chat isn't running: the choice is used when it next starts. Anything else is worth saying.
      if (!/isn.t running/.test((e as Error).message)) note = `Couldn’t switch the running chat now (${(e as Error).message}). The new model is used when it next starts.`
    }
    if (note) chat.postNotice(id, note)
    return { state }
}

export function registerModelCatalogIpc(handle: (channel: string, fn: (...args: any[]) => unknown) => void, chat: ChatSwitch): void {
  handle('chat:model', (id: string, model: string) => chooseChatModel(id, model, chat))
  // The list now (asking once, in the background, if there has never been a good answer).
  handle('models:get', () => {
    catalog.ensure()
    return catalog.get()
  })
  handle('models:refresh', () => catalog.refresh())
  // Kept for older windows and remote clients; current provider rows use the
  // provider-neutral handler in providerModelSettings.ts.
  handle('models:toggle', (kind: 'model' | 'effort', key: string, on: boolean) => {
    const list = catalog.get()
    const before = cleanModelToggles(getState().settings)
    const next = kind === 'effort'
      ? (EFFORT_ORDER as readonly string[]).includes(key) ? setEffortToggle(list, before, key as ChatEffort, !!on) : before
      : setModelToggle(list, before, String(key), !!on)
    return updateState((s) => {
      if (kind === 'model' && s.settings.modelModes) {
        s.settings.modelModes = { ...s.settings.modelModes, [String(key)]: next.offModels.includes(String(key)) ? 'off' : 'auto' }
      }
      if (next.offModels.length) s.settings.disabledModels = next.offModels
      else delete s.settings.disabledModels
      if (next.offEfforts.length) s.settings.disabledEfforts = next.offEfforts
      else delete s.settings.disabledEfforts
    })
  })
  // Settings > Models: one model or effort level switched on or off, saved at once. The last model
  // and the last effort can't go off (setModelToggle/setEffortToggle ignore it). Off also
  // holds affected live turns through store.updateState's model run guard.
}
