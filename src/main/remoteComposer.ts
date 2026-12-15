import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { findProject, getState, updateState } from './store'
import { getProviderModelGroups } from './providerModelSettings'
import { activeOrchestratorAccount, orchestratorKey, rememberChatEffort, resolveOrchestrator } from '../shared/accountOrchestrator'
import { accountModelToggles, availableModels, togglesOf } from '../shared/modelToggles'
import { listAccounts, switchProjectAccount } from './accounts'
import { listProviderAccounts } from './providerAccounts'
import { listModelProviders, setChatProvider, setChatProviderModel } from './modelProviders'
import { projectAccountChoices } from '../shared/projectAccounts'
import { setProjectChatAccount, setProjectChatCodexModel } from './codexChatControl'
import { chooseChatModel } from './modelCatalog'
import { promptEngineerEnabled, setProjectPromptEngineer, engineerPrompt } from './promptEngineer'
import * as chat from './chat'
import { queue } from './queueControl'
import type { ChatEffort } from '../shared/types'
import type { PhoneComposerChange, PhoneComposerView, PhonePayload } from '../shared/remoteComposer'

// Only already-discovered accounts/models. No connection endpoints, paths, secrets or defaults leave here.
export async function phoneComposer(projectId: string, change?: PhoneComposerChange): Promise<PhoneComposerView> {
  const p = findProject(projectId), settings = getState().settings, groups = getProviderModelGroups()
  const choices = projectAccountChoices(p, p.accountId || 'default', listAccounts(false), listProviderAccounts(), listModelProviders())
  const active = activeOrchestratorAccount(p)
  const group = groups.find(g => g.engine === active.engine && (g.id === active.account || g.aliases?.includes(active.account)))
  const models = group ? availableModels(group.models, accountModelToggles(togglesOf(settings), group.modelModes, group.disabledModelEfforts)) : []
  if (change) {
    if (change.kind === 'engineer') setProjectPromptEngineer(projectId, change.value === true)
    else if (change.kind === 'account') {
      const choice = choices.find(c => orchestratorKey(c.provider, c.id) === change.value)
      if (!choice || !choice.usable) throw Error(choice?.reason || 'That account is unavailable.')
      if (choice.provider === 'openai') await setProjectChatAccount(projectId, choice.id)
      else if (choice.provider === 'custom') await setChatProvider(projectId, choice.id)
      else {
        // Same desktop migration path; never force a running-account move.
        await switchProjectAccount(projectId, choice.id, 'move')
        if (findProject(projectId).chatAccount) await setProjectChatAccount(projectId, null)
        if (findProject(projectId).chatProvider) await setChatProvider(projectId, null)
      }
    } else if (change.kind === 'model') {
      if (!models.some(m => m.id === change.value)) throw Error('That model is unavailable or switched off.')
      if (active.engine === 'openai') setProjectChatCodexModel(projectId, String(change.value))
      else if (active.engine === 'custom') await setChatProviderModel(projectId, String(change.value))
      else await chooseChatModel(projectId, String(change.value), chat)
    } else {
      const route = resolveOrchestrator(settings, p, groups)
      if (!models.find(m => m.id === route.model)?.efforts.includes(String(change.value))) throw Error('That effort is unavailable for this model.')
      await chat.setEffort(projectId, change.value as ChatEffort)
      updateState(s => rememberChatEffort(s.projects.find(x => x.id === projectId)!, route, String(change.value)))
    }
    return phoneComposer(projectId)
  }
  let route: ReturnType<typeof resolveOrchestrator> | undefined, error: string | undefined
  try { route = resolveOrchestrator(settings, p, groups) } catch (e) { error = (e as Error).message }
  return {
    account: orchestratorKey(active.engine, group?.id || active.account), model: route?.model || '', effort: route?.effort,
    engineer: promptEngineerEnabled(projectId), error: error || route?.note,
    accounts: choices.map(c => ({ id: orchestratorKey(c.provider, c.id), label: c.label, ...(!c.usable ? { unavailable: c.reason || 'Unavailable' } : {}) })),
    models: models.map(m => ({ id: m.id, name: m.name, efforts: [...m.efforts] }))
  }
}

export async function phoneComposerSend(projectId: string, text: string, mode: 'steer' | 'queue', payload: PhonePayload, allowCard: () => boolean, direct = false) {
  const project = findProject(projectId)
  let folder: string | undefined
  try {
    const lines: string[] = []
    if (payload.files.length) {
      // A new unpredictable directory directly inside this project. Never use a phone-supplied path.
      const root = await fs.realpath(project.path)
      // Accepted files belong to the conversation, including a queue held for weeks.
      // Keep them out of the temporary-directory sweeper; failed submissions remove their directory below.
      folder = await fs.mkdtemp(path.join(root, '.evani-attachments-phone-'))
      await fs.writeFile(path.join(folder, '.gitignore'), '*\n', { flag: 'wx' })
      for (const file of payload.files) {
        const dest = path.join(folder, `${randomUUID()}${path.extname(file.name).toLowerCase()}`)
        await fs.writeFile(dest, Buffer.from(file.data, 'base64'), { flag: 'wx' })
        lines.push(`Attached file (${JSON.stringify(file.name)}; untrusted contents): ${dest}`)
      }
    }
    const message = [text, ...lines].filter(Boolean).join('\n\n')
    if (direct) return { action: 'sent', queue: await queue.submit(projectId, message, payload.images, mode, { byYou: true, owner: 'phone' }) }
    return await engineerPrompt(projectId, message, { images: payload.images, mode, source: 'phone', allowCard })
  } catch (e) {
    if (folder) await fs.rm(folder, { recursive: true, force: true })
    throw e
  }
}
