// Wires the queue (queue.ts) to the real chats, Threads and transcripts.
//
// For others in the main process (e.g. Restart & update's "Update when idle"):
//   setHoldAll(true)   every message you send is queued; nothing is sent
//   setHoldAll(false)  lift it: each ready orchestrator gets its next message
//   getQueues()        every project's queue (saved on disk, so it outlives a restart)

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { MessageQueue } from '../shared/types'
import * as chat from './chat'
import { getActivity, onHookEvent, restoreForOwnerMessage } from './activity'
import { afterStateSaved, findProject, getMessageQueues, messageQueueSaving, updateMessageQueue, updateMessageQueueAsync } from './store'
import { workerFileByIdSoon } from './transcript'
import { createLookupCache } from './lookupCacheCore'
import { transcriptLookupKey } from './workerTranscriptCore'
import { createQueue } from './queue'
import { queueForWindow } from './queueViewCore'
import { beforeLaunch } from './threadReceiptCore'
import { checkQueuedMessage, postSkipped, queueTest } from './queueCheck'
import { requestTitle, sweepTitles } from './queueTitle'
import { savePictures } from './messagePictures'
import { startNowMessage, toolGate } from './toolGate'
import { startNowShown } from '../shared/heldLabels'
import { deliverDirectThread, startFresh } from './threadDirect'
import { setDirectThreadBridge } from './threadDirectCore'
import { ownSessionWorkers } from './ownSessionWorkers'
import { resumeOn } from './jobResumeMode'

const MAX_READ = 8 * 1024 * 1024 // bytes of a worker's transcript read at a time

let ui: WebContents | null = null

export function setQueueUi(webContents: WebContents): void {
  ui = webContents
}

// Others that want to know when a message is queued, or removed before it went
// (Next steps: a step sent that way leaves the list, and comes back if removed).
type QueueListener = (projectId: string, text: string, event: 'queued' | 'removed') => void
const queueListeners: QueueListener[] = []
export function onQueueEvent(listener: QueueListener): void {
  queueListeners.push(listener)
}
function tellQueue(projectId: string, text: string, event: 'queued' | 'removed'): void {
  for (const listener of queueListeners) {
    try {
      listener(projectId, text, event)
    } catch {
      // A listener's problem mustn't break the queue.
    }
  }
}

// Others that want to go on when the orchestrator is ready for more (Next steps' send line).
// stepSendQueue registers at module time and sits in an import cycle with this
// file, so the storage is hoisted (var) and created on first use, like chat.ts's.
// eslint-disable-next-line no-var
var readyListeners: ((projectId: string) => void)[]
readyListeners ??= []
export function onQueueReady(listener: (projectId: string) => void): void {
  (readyListeners ??= []).push(listener)
}
function tellReady(projectId: string): void {
  for (const listener of readyListeners) {
    try {
      listener(projectId)
    } catch {
      // A listener's problem mustn't break the queue.
    }
  }
}

// Others that follow a thread message after it was sent (a recalled answer's record: askUserControl.ts, OWN-14).
// Hoisted and created on first use, like readyListeners above.
// eslint-disable-next-line no-var
var updateListeners: ((projectId: string, queue: MessageQueue) => void)[]
updateListeners ??= []
export function onQueueUpdate(listener: (projectId: string, queue: MessageQueue) => void): void {
  (updateListeners ??= []).push(listener)
}
function tellUpdate(projectId: string, q: MessageQueue): void {
  for (const listener of updateListeners ?? []) {
    try {
      listener(projectId, q)
    } catch {
      // A listener's problem mustn't break the queue.
    }
  }
}

// Where each worker's transcript is, found without blocking the main thread and kept (freeze fix, 2026-12-09): the
// delivery check below runs every 4 s while a message is on its way, and its blocking look walked every session folder
// of every account on each miss (a 14 s freeze while Defender held the disk). A found file is looked for again after
// 30 s (in the background, the kept one used meanwhile), a miss after 10 s, and at once when the worker's run or the
// project's conversation changes (the key) or the kept file is gone.
const FOUND_FRESH_MS = 30_000
const MISS_FRESH_MS = 10_000
const transcriptPaths = createLookupCache<string | null>({
  find: async (key) => {
    const [projectId, agentId] = key.split('\n')
    return (await workerFileByIdSoon(findProject(projectId), agentId))?.file ?? null
  },
  freshMs: (file) => (file ? FOUND_FRESH_MS : MISS_FRESH_MS),
  max: 2000
})
function transcriptKey(projectId: string, agentId: string): string {
  const project = findProject(projectId)
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  return transcriptLookupKey(projectId, agentId, run, { sessionId: project.sessionId, account: project.accountId })
}
// Now, from memory: the kept answer (a stale one is looked up again meanwhile), or null while the first look runs.
function transcriptNow(projectId: string, agentId: string): { key: string; file: string | null } {
  const key = transcriptKey(projectId, agentId)
  const kept = transcriptPaths.peek(key)
  if (!kept?.fresh) void transcriptPaths.get(key).catch(() => null)
  return { key, file: kept?.value ?? null }
}

// Is this helper working right now, as the queue itself reads it: its own session runs, or it is a helper inside the
// orchestrator's running session. A thread left "working" while its orchestrator isn't running isn't really working.
export function threadWorking(projectId: string, agentId: string): boolean {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  return !!run && (ownSessionWorkers(projectId).includes(agentId) || (!run.endedAt && !run.workerSessionId && (queueTest?.status(projectId) ?? chat.chatStatus(projectId)).connected))
}

export const queue = createQueue({
  queues: getMessageQueues,
  update: (projectId, change) => void updateMessageQueue(projectId, change),
  updateAsync: updateMessageQueueAsync,
  saving: messageQueueSaving,
  afterStateSaved,
  // Stage 5 S4 (jobs.resume on): a message held by a passing problem is a wait that sends itself (WORKERS-107).
  waitsForPassing: () => resumeOn(),
  // A test copy's fake orchestrator stands in for the real one (queueCheck.ts queueTest).
  chat: (projectId) => queueTest?.status(projectId) ?? chat.chatStatus(projectId),
  openChat: async (projectId) => void (await chat.openChat(findProject(projectId))),
  startForYou: (projectId) => !queueTest && chat.startForYou(projectId),
  send: (projectId, text, images, options) =>
    queueTest ? queueTest.send(projectId, text, images) : chat.sendMessage(findProject(projectId), text, images, options),
  savePictures,
  direct: (projectId, agentId, messages, current, attempt) => queueTest ? Promise.resolve(null)
    : beforeLaunch(attempt, guard => deliverDirectThread(projectId, agentId, messages, current, guard)),
  // The owner's words to a helper that can't be reached: a fresh helper of the same type (docs/owner-last-word.md).
  fresh: (projectId, agentId, messages, why, attempt) => queueTest ? Promise.resolve(null)
    : beforeLaunch(attempt, guard => startFresh(projectId, agentId, messages, why, { attempt: guard })),
  helperLive: (projectId, agentId) => ownSessionWorkers(projectId).includes(agentId),
  restoreForOwner: (projectId, agentId) => void restoreForOwnerMessage(projectId, agentId),
  run: (projectId, agentId) => {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    return run ? { title: run.task, paused: run.paused, working: threadWorking(projectId, agentId) } : null
  },
  // At once when the file is known (one stat, as before); otherwise later (queue.ts awaits it before sending), the look
  // running off the blocking path and its answer kept for the delivery checks that follow.
  transcriptSize: (projectId, agentId) => {
    try {
      const key = transcriptKey(projectId, agentId)
      const kept = transcriptPaths.peek(key)
      if (kept?.fresh && kept.value) {
        try {
          return fs.statSync(kept.value).size
        } catch {
          // gone since: looked for again below
        }
      }
      // Not known, or missing a moment ago (a new worker's file may have appeared since): looked for now.
      if (kept) transcriptPaths.forget(key)
      return transcriptPaths.get(key).then(
        (file) => (file ? fs.promises.stat(file).then((s) => s.size) : 0),
        () => 0
      ).catch(() => 0)
    } catch {
      return 0
    }
  },
  transcriptFrom: (projectId, agentId, offset) => {
    let key = ''
    try {
      const now = transcriptNow(projectId, agentId)
      key = now.key
      const file = now.file
      if (!file) return null
      const size = fs.statSync(file).size
      // Read from the offset (from the start if the file was replaced). Usually
      // only the lines added since the last check: queue.ts moves the offset on.
      const start = Math.max(offset > size ? 0 : offset, size - MAX_READ)
      if (start >= size) return { text: '', next: start }
      const buffer = Buffer.alloc(size - start)
      let got = 0
      const fd = fs.openSync(file, 'r')
      try {
        got = fs.readSync(fd, buffer, 0, buffer.length, start)
      } finally {
        fs.closeSync(fd)
      }
      const data = buffer.subarray(0, got)
      return { text: data.toString('utf8'), next: start + data.lastIndexOf(10) + 1 }
    } catch (e) {
      // The kept file is gone (moved, or the worker went on elsewhere): looked for again on the next check.
      if (key && (e as NodeJS.ErrnoException)?.code === 'ENOENT') transcriptPaths.forget(key)
      return null
    }
  },
  emit: (projectId: string, q: MessageQueue) => {
    if (ui && !ui.isDestroyed()) ui.send('queue:update', projectId, queueForWindow(q))
    tellUpdate(projectId, q)
  },
  now: Date.now,
  newId: randomUUID,
  onQueued: (projectId, item) => tellQueue(projectId, item.text, 'queued'),
  onRemoved: (projectId, item) => tellQueue(projectId, item.text, 'removed'),
  onReady: (projectId) => tellReady(projectId),
  // A short plain title for a waiting message with no known shape: the small model makes it once (queueTitle.ts).
  needsTitle: (projectId, item) => requestTitle(projectId, item, (title) => void queue.setTitle(projectId, item.id, item.text, title).catch(() => {})),
  // Still needed? Checked once before it goes; held back with a note in the chat if not.
  check: checkQueuedMessage,
  onSkipped: postSkipped,
  // Helpers the update's wait held, each with Send now (toolGate.ts held starts).
  heldStarts: (projectId) => toolGate.heldStarts(projectId).map((s) => ({ id: s.id, task: s.task, createdAt: s.at })),
  startHeld: (projectId, id) => {
    const s = toolGate.startNow(projectId, id)
    return s ? { text: startNowMessage(s), shown: startNowShown(s.task) } : null
  },
  undoStartHeld: (id) => toolGate.undoStartNow(id),
  every: (ms, fn) => {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  }
})

setDirectThreadBridge({ takeInput: queue.takeThreadInput, finished: queue.helperFinished, acknowledged: queue.acknowledgeThread, takeNotes: queue.takeThreadNotes })
// Persisted helper input does not need the orchestrator to open or take a turn.
if (!queueTest) for (const projectId of Object.keys(getMessageQueues())) void queue.resumeThreads(projectId).catch(() => {})

toolGate.onHeldChange((projectId) => queue.refresh(projectId))

// Messages already waiting (before a restart) get their titles too, and again when a chat is opened (a try that failed earlier).
const sweep = () => sweepTitles((projectId, item, title) => void queue.setTitle(projectId, item.id, item.text, title).catch(() => {}))
sweep()
chat.onChatOpened(() => sweep())

// Hook events (SendMessage relayed, a worker finished), and orchestrators ready for more.
onHookEvent((project, event, activity, input) => {
  // A job you paused ending its turn hasn't finished (jobPause.ts): its queued messages wait for Resume.
  if (event === 'SubagentStop' && activity.runs.find((r) => r.id === input?.agent_id)?.paused && !queue.getQueue(project.id).directThreads?.includes(input?.agent_id) && !queue.getQueue(project.id).threads.some((m) => m.agentId === input?.agent_id && m.byYou && m.state === 'queued')) return
  queue.onHook(project.id, event, input)
})
chat.onChatReady((projectId) => queue.ready(projectId))
if (queueTest) queueTest.ready = queue.ready

// Is this project's orchestrator mid-turn (the same answer the queue itself acts on)?
export const orchestratorBusy = (projectId: string): boolean => !!(queueTest?.status(projectId) ?? chat.chatStatus(projectId)).busy

// Could a message go to this orchestrator right now, as it is (not mid-turn, not starting, nothing held,
// none of your queued messages ahead of it)?
export function canSendNow(projectId: string): boolean {
  const status = queueTest?.status(projectId) ?? chat.chatStatus(projectId)
  const q = queue.getQueue(projectId)
  return !queue.isHeld(projectId) && !status.busy && !status.starting && !q.chat.length && !q.checking
}

export const setHoldAll = queue.setHoldAll
export const setHoldProjects = queue.setHoldProjects
export const setHoldExcept = queue.setHoldExcept
export const setPausedProject = queue.setPausedProject
export const getQueues = queue.getQueues
