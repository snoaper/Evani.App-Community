// Idle project chats let their Claude session go, wired up (the rule: chatIdleCore.ts; SAFE-20). Every CHECK_EVERY_MS
// the open chats are looked at (in memory, no process list): one idle for IDLE_CLOSE_MS that isn't among the
// KEEP_WARM_IDLE used most recently, isn't on screen and has nothing waiting on it lets its session go. Its conversation
// is saved; its next message (or opening its project) starts it again where it left off. Each one is logged in
// health.log ("chat-idle-closed").

import * as chat from './chat'
import { getState } from './store'
import { isProjectShown } from './popoutWindows'
import { getQueues } from './queueControl'
import { getActivity } from './activity'
import { healthLog, noteActivity } from './freezeWatch'
import { headless } from './health'
import { isAssistant } from '../shared/assistant'
import { CHECK_EVERY_MS, idleToClose, type ChatFact } from './chatIdleCore'

function facts(): ChatFact[] {
  const s = getState()
  let queues: ReturnType<typeof getQueues> = {}
  try {
    queues = getQueues()
  } catch {
    // No queue yet: nothing is queued.
  }
  return chat.idleChatFacts().map((f) => {
    const project = s.projects.find((p) => p.id === f.projectId)
    let liveRuns = 0
    try {
      liveRuns = getActivity(f.projectId).runs.filter((r) => !r.endedAt && !r.paused).length
    } catch {
      // A project whose record can't be read keeps its session (counted as busy below).
      liveRuns = 1
    }
    const dispatches = (s.claudeDispatches ?? []).filter((d) => (d as { projectId?: string }).projectId === f.projectId).length
    const queued = (queues[f.projectId]?.chat.length ?? 0)
    return {
      projectId: f.projectId,
      running: f.running,
      busy: f.busy,
      web: f.web,
      // On screen in the main window or a pop-out (popoutWindows.ts).
      onScreen: s.selectedProjectId === f.projectId || isProjectShown(f.projectId),
      assistant: isAssistant(f.projectId),
      keepWarm: !!project?.keepWarm,
      waiting: f.waiting + liveRuns + dispatches + queued,
      lastActiveAt: f.lastActiveAt
    }
  })
}

function check(): void {
  const now = Date.now()
  let list: ChatFact[]
  try {
    list = facts()
  } catch {
    return
  }
  for (const id of idleToClose(list, now)) {
    const f = list.find((x) => x.projectId === id)!
    if (!chat.closeIdleSession(id)) continue
    const name = getState().projects.find((p) => p.id === id)?.name ?? id
    healthLog('chat-idle-closed', { projectId: id, name, idleMin: Math.round((now - f.lastActiveAt) / 60_000), running: list.filter((x) => x.running).length })
    noteActivity(`Let ${name}'s idle chat session go (idle ${Math.round((now - f.lastActiveAt) / 60_000)} min); its next message starts it again`)
  }
}

let timer: ReturnType<typeof setInterval> | null = null
export function startChatIdle(): void {
  if (timer || headless) return
  timer = setInterval(check, CHECK_EVERY_MS)
  timer.unref?.()
}
