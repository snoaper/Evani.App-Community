// Keeping agents out of Evani.App's private data (the rule is in
// dataGuardCore.ts): the PreToolUse hook the orchestrator and its workers, web
// chats and App Studio's edits get. It only ever refuses a step.

import { app } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { dataGuardMessage, dataGuardRefusal, type DataGuardContext } from './dataGuardCore'
import { syncWorkOfHelper } from './syncJobLookup'
import { dataFolderPaths } from '../../scripts/dataFolder.mjs'

const BETA_DATA_FOLDER_NAME = 'Evani.App Beta'

// Every Evani.App data folder agents are kept out of: this run's data folder,
// and the standard one under both names (it was "VibeDeck" before the rename,
// and the old path links to the new one). A test instance has its own.
// The Evani.App Beta's own folder too (rust-shell package.mjs --data-folder):
// it holds the same kind of sign-ins and keys. Also the Codex sandbox's deny
// list (codexGuard.ts).
export function dataGuardDirs(): string[] {
  const appData = app.getPath('appData')
  const { current, legacy } = dataFolderPaths(appData)
  return [...new Set([app.getPath('userData'), current, legacy, path.join(appData, BETA_DATA_FOLDER_NAME)])]
}

// `agentId`: the helper taking the step (Claude Code's agent_id; none on the chat's own turn). A helper filed under a job
// placed here from the owner's other PC may write in that job's own work folder (syncJobLookup.ts, dataGuardCore.ts).
function context(projectId?: string, agentId?: unknown): DataGuardContext {
  return { dataDirs: dataGuardDirs(), projectId, appData: app.getPath('appData'), home: os.homedir(), ownWork: syncWorkOfHelper(projectId, agentId), env: process.env }
}

// The tools whose paths the guard reads: if the check itself fails on one, the step is refused (never let through on a
// guess). Any other tool passes as before.
const GUARDED_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'BashOutput'])

// The hook's answer for one step: a refusal, or nothing.
export function dataGuardHook(projectId: string | undefined, input: any, fallbackCwd: string): object {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const deny = (why: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } })
  try {
    const r = dataGuardRefusal(String(input.tool_name ?? ''), input.tool_input, input.cwd || fallbackCwd, context(projectId, input.agent_id))
    // Only ever a refusal: never an Allow card about folder access (the owner's safety guide), never let through on a guess.
    if (!r) return {}
    return deny(dataGuardMessage(r))
  } catch {
    if (!GUARDED_TOOLS.has(String(input?.tool_name ?? ''))) return {}
    return deny(dataGuardMessage({ reason: "Evani.App couldn't check where this step's paths really lead, so it is kept out on the safe side" }))
  }
}
