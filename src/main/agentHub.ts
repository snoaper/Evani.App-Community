// Wires the message hub between agents (agentHubCore.ts; docs/agent-hub.md) to the real app: every
// project and its threads (the registry, read live), each project's orchestrator chat (Claude, OpenAI
// or a custom model; a message goes in as an automatic check-in, never "you wrote", the same path as
// the support desk's requests), when that chat is free (the queue), the threads' timelines
// (activity.ts), a saved copy of the messages (userData/agent-hub.json) and a log of ids and lengths
// (logs/agent-hub.jsonl, never the words). No model calls anywhere in the delivery path.

import { refuseIfShredding } from './shredGate'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { getActivity, onHookEvent, onRunEnded, updateExternalRun } from './activity'
import { getState } from './store'
import { chatStatus, openChat, postNotice, sendMessage } from './chat'
import { canSendNow, onQueueReady } from './queueControl'
import { onReleaseAskWaits } from './askUserTool'
import { isSideBySide } from './sideBySide'
import { usagePauseOf } from './usagePauseControl'
import { writeFileAtomicSync } from './atomicWriteCore'
import { setAgentHub } from './agentHubTool'
import { createAgentHub, type HubChat } from './agentHubCore'
import { MESSAGE_ID_PREFIX } from '../shared/agentHub'

const SAVE_DELAY_MS = 1000
const PUMP_DELAY_MS = 250 // after the support desk's own pump, so a worker's request goes first

const projectOf = (projectId: string) => getState().projects.find((p) => p.id === projectId)

let userData: string | null = null
const dataDir = (): string => (userData ??= app.getPath('userData'))
const saveFile = (): string => path.join(dataDir(), 'agent-hub.json')

function auditLine(line: Record<string, unknown>): void {
  try {
    const dir = path.join(dataDir(), 'logs')
    void fs.promises
      .mkdir(dir, { recursive: true })
      .then(() => fs.promises.appendFile(path.join(dir, 'agent-hub.jsonl'), JSON.stringify(line) + '\n'))
      .catch(() => {})
  } catch {
    // No log: the message still goes.
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function saveSoon(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      hub.prune()
      writeFileAtomicSync(saveFile(), JSON.stringify(hub.snapshot()))
    } catch {
      // Saving is best effort; the messages are still in memory.
    }
  }, SAVE_DELAY_MS)
  saveTimer.unref?.()
}

function chatOf(projectId: string): HubChat | null {
  const p = projectOf(projectId)
  if (!p) return null
  const provider = p.chatProvider ? 'custom' : p.chatAccount ? 'openai' : 'claude'
  let open = false
  let busy = false
  try {
    const s = chatStatus(projectId)
    open = s.open
    busy = s.busy || s.starting || s.compacting
  } catch {
    // Unknown: shown as closed; a message still waits for it.
  }
  const account = provider === 'openai' ? p.chatAccount : provider === 'claude' ? p.accountId : undefined
  return { provider, ...(account ? { account } : {}), open, busy }
}

const hub = createAgentHub({
  now: Date.now,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
  newId: () => `${MESSAGE_ID_PREFIX}${randomUUID().slice(0, 8)}`,
  projects: () => getState().projects.map((p) => ({ id: p.id, name: p.name })),
  runs: (projectId) => (projectOf(projectId) ? getActivity(projectId).runs : []),
  chat: chatOf,
  idle: canSendNow,
  // Thrown reasons hold the message (kept, shown on the sender's thread, retried on a timer).
  sendToOrchestrator: async (projectId, text, shown) => {
    if (isSideBySide()) throw Error('a side-by-side copy never messages the orchestrator')
    const project = projectOf(projectId)
    if (!project) throw Error('its project is gone')
    refuseIfShredding(projectId) // Shred project (shredGate.ts, SAFE-28/SAFE-50): nothing is sent to it once its shred starts
    if (usagePauseOf(projectId)) throw Error('a usage pause holds this project')
    if (!chatStatus(projectId).open) await openChat(project)
    if (usagePauseOf(projectId)) throw Error('a usage pause holds this project')
    sendMessage(project, text, [], { auto: true, shown })
  },
  record: (projectId, runId, entries) => updateExternalRun(projectId, runId, { agentMessages: entries }),
  notice: (projectId, text) => postNotice(projectId, text),
  audit: auditLine,
  changed: saveSoon
})

// Messages from before a restart, minus those whose project's jobs have been cleared.
try {
  const file = saveFile()
  if (fs.existsSync(file)) {
    hub.load(JSON.parse(fs.readFileSync(file, 'utf8')))
    hub.prune()
  }
} catch {
  // A damaged copy: start empty (nothing else depends on it).
}

setAgentHub(hub)

// A worker stopped: its unread messages stay; each sender is told plainly if no one carries it on.
onHookEvent((project, event, _activity, input) => {
  if (event === 'SubagentStop' && input?.agent_id) hub.workerEnded(project.id, String(input.agent_id))
})
onRunEnded((projectId, runId) => hub.workerEnded(projectId, runId))

// The orchestrator is free again: messages for it go into its chat.
onQueueReady((projectId) => {
  const t = setTimeout(() => void hub.pump(projectId), PUMP_DELAY_MS)
  t.unref?.()
})

// Restart & update, or a usage pause: waiting calls return now.
onReleaseAskWaits((projectIds) => hub.releaseAll(projectIds))
