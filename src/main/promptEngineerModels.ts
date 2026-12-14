// The models the Vibe prompt engineer can run on (Settings > General).
//
// Claude Code reports them through the Agent SDK's supportedModels(). The
// orchestrators' live queries can't be used for this: they're started with
// availableModels: ['opus'] (orchestrator.ts), which narrows their list. So a
// refresh starts a bare query as Account 1 that never sends a prompt, asks for
// the list and closes: about a second, and no tokens. The last list is kept in
// userData/prompt-engineer-models.json; until there is one (or when Claude Code
// can't be started) the picker shows BUILTIN_ENGINEER_MODELS.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { query, type Options } from '@anthropic-ai/claude-agent-sdk'
import { normalizeModels, type EngineerModelList } from '../shared/promptEngineer'
import { claudeEnv } from './claude'
import { DEFAULT_ACCOUNT } from './accountDirs'
import { getState } from './store'
import { accountName, ownSession } from './procOwner'
import { modelListSettings } from './modelCatalogCore'

const STALE_MS = 6 * 60 * 60 * 1000 // ask Claude Code again after this
const ASK_TIMEOUT_MS = 20_000

const cacheFile = () => path.join(app.getPath('userData'), 'prompt-engineer-models.json')

// The saved list, or the built-in one (source 'builtin', no models: the picker fills them in).
export function savedEngineerModels(): EngineerModelList {
  try {
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'))
    const models = normalizeModels((saved.models ?? []).map((m: any) => ({ value: m.id, displayName: m.name, supportsEffort: m.effort })))
    if (models.length) return { models, source: 'claude', at: typeof saved.at === 'number' ? saved.at : undefined }
  } catch {
    // Not asked yet, or unreadable.
  }
  return { models: [], source: 'builtin' }
}

let asking: Promise<EngineerModelList> | null = null

// Ask Claude Code for its list (unless the saved one is recent and `force` is off).
// Never throws: on failure the saved (or built-in) list comes back.
export function refreshEngineerModels(force = false): Promise<EngineerModelList> {
  const saved = savedEngineerModels()
  if (!force && saved.source === 'claude' && saved.at && Date.now() - saved.at < STALE_MS) return Promise.resolve(saved)
  asking ??= askSupportedModelRows()
    .then(normalizeModels)
    .then((models) => {
      if (!models.length) return savedEngineerModels()
      const list: EngineerModelList = { models, source: 'claude', at: Date.now() }
      fs.mkdirSync(path.dirname(cacheFile()), { recursive: true })
      fs.writeFileSync(cacheFile(), JSON.stringify({ models, at: list.at }))
      return list
    })
    .catch(() => savedEngineerModels())
    .finally(() => {
      asking = null
    })
  return asking
}

// Claude Code's own rows, untouched (modelCatalog.ts reuses this for the chat's model picker).
export async function askSupportedModelRows(account = DEFAULT_ACCOUNT): Promise<unknown[]> {
  const claudePath = getState().settings.claudePath.trim()
  // A prompt that never comes: the session starts, answers control requests, sends nothing.
  const prompt = (async function* () {
    await new Promise(() => {})
  })() as AsyncIterable<never>
  const env = claudeEnv(account)
  // No settings files: an account's own `availableModels` would hide models (modelListSettings).
  let userSettings: unknown = null
  try {
    userSettings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'), 'utf8'))
  } catch {
    // None, or unreadable: nothing to carry over.
  }
  const options: Options = {
    cwd: os.homedir(),
    env,
    persistSession: false,
    settingSources: [],
    settings: modelListSettings(userSettings),
    ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {})
  }
  // Inside Evani.App's own jobs while it runs (procOwner.ts); it only waits for the list request.
  // Not asked of the pause gate (pauseGateCore.ts) on purpose: it sends no prompt, so no model turn
  // and no tokens, and it ends by itself within ASK_TIMEOUT_MS.
  const owned = ownSession(options, { name: 'Model list for the prompt engineer', account: accountName(account), project: os.homedir(), projectId: '', kind: 'models' }, { belowNormal: true })
  owned.waitingWhen(() => true)
  const q = query({ prompt, options })
  owned.onStop(() => q.close())
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Claude Code took too long to list its models.')), ASK_TIMEOUT_MS)
      })
    ])
  } finally {
    clearTimeout(timer)
    owned.end()
    q.close()
  }
}
