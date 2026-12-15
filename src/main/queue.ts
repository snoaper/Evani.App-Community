// Queue and steer: what happens to a message you write while Claude is working.
//
//   Steer  Sent at once. Claude Code hands it to Claude at its next step (between
//          tool calls) in the same turn: priority "next", see chat.ts sendMessage.
//   Queue  Held here and sent as a new turn once the current turn ends, one per
//          turn. You can edit, reorder or remove queued messages, or steer one now.
//   When Claude isn't working, both just send.
//   While Claude Code is still starting (or isn't signed in), both are queued
//   and sent once it's ready, so nothing typed straight after launch is lost.
//
// Threads: known helpers receive user messages directly (threadDirect.ts).
// Running Claude helpers take input through their own tool-step hooks. Codex
// exec waits until exit and resumes its saved thread. Finished Claude helpers
// resume their own session with full history. Notes wait for the orchestrator's
// next real turn. The old SendMessage relay remains for uncovered thread cards.
//
// Hold all (setHoldAll, while Evani.App pauses to update): Evani.App's own messages
// (worker reports, handoffs, nudges) are queued and nothing of theirs goes out until
// it's lifted. Queues are saved, so they're sent after a restart too (when the
// orchestrator is ready again). setHoldProjects does the same for some projects only
// (a usage pause holds one account's projects until its limit resets, usagePause.ts),
// setPausedProject for one you paused (workPause.ts).
//
// Your own messages (byYou: typed in a chat or a thread, from the phone, a card you
// confirmed, or Send now) are your choice: no pause holds them. They go at once,
// pictures included, and the pause copes (pause.ts yourMessage). Only two short
// moments still hold them, and they go by themselves straight after: the restart
// itself (setYoursThroughUpdate off: the plan is final and Evani.App is closing, or
// it's starting again and the resume messages go first), and a work or usage pause
// still stopping work at its safe point (setSettling, under a minute or so).
//
// Helpers waiting for the update (heldStarts, toolGate.ts): a helper the orchestrator tried to
// start while Restart & update waits shows in the held list. Left alone it starts after the
// restart; Send now (startHeldNow) starts exactly that one at once.
//
// Still needed? A message you queued from the message box is checked once, just
// before it goes (QueueDeps.check, queueCheckCore.ts): if it was already done, or
// you cancelled or repeated it since, it's held as skipped with the reason, and
// Send it anyway (restoreSkipped) puts it back exactly as it was.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// without Electron (tests/queue.test.mjs). queueControl.ts wires it up.
// Type-only imports, no runtime ones.

import type { HeldStartItem, ImageAttachment, MessageQueue, QueuedMessage, SendMode, SkippedMessage, ThreadMessage } from '../shared/types'
import { addThreadNote, deliveryFailureKind, directInputText, threadNotesText, type DirectResult } from './threadDirectCore.ts'
import { deliveryWait } from '../shared/jobResume.ts'
import { neutraliseOwnerMarks, type OwnerVia } from '../shared/ownerWord.ts'
import { FINISHED_HELPER_NOTICE } from '../shared/researchDelivered.ts'
import { sentRemoved, sentCanDeliver } from './sentMessageBridge.ts'
import { BUNDLE_CHECK_PREFIX, BUNDLE_HOLD_PREFIX } from '../shared/claudePlacement.ts'

const KEEP_DELIVERED_MS = 24 * 3600 * 1000

// How a message the update pause queued shows and counts when it goes (QueuedMessage.shown/auto/thread).
// `owner`: the owner typed it (src/shared/ownerWord.ts): it reaches the orchestrator with the owner-message header.
export type SentAs = { shown?: string; auto?: boolean; thread?: string; workerModelJob?: string; continueWorkerModelJob?: boolean; recoveryOf?: string; qqTaskId?: string; continueQQTask?: boolean; submissionId?: string; owner?: OwnerVia }
const sentAs = (a: SentAs | undefined): SentAs => ({
  ...(a?.owner ? { owner: a.owner } : {}),
  ...(a?.submissionId ? { submissionId: a.submissionId } : {}),
  ...(a?.shown !== undefined ? { shown: a.shown } : {}),
  ...(a?.auto ? { auto: true } : {}),
  ...(a?.workerModelJob ? { workerModelJob: a.workerModelJob } : {}),
  ...(a?.continueWorkerModelJob === true ? { continueWorkerModelJob: true } : {}),
  ...(a?.recoveryOf ? { recoveryOf: a.recoveryOf } : {}),
  ...(a?.qqTaskId ? { qqTaskId: a.qqTaskId } : {}),
  ...(a?.continueQQTask === true ? { continueQQTask: true } : {}),
  ...(a?.thread !== undefined ? { thread: a.thread } : {})
})
// The send options for one (none for a plain message, so its call stays as it always was).
const optionsOf = (m: SentAs, byYou = false): [] | [SentAs & { byYou?: boolean }] => {
  const o = { ...sentAs(m), ...(byYou ? { byYou: true } : {}) }
  return Object.keys(o).length ? [o] : []
}
// The messages that always reach a helper (docs/owner-last-word.md): the owner's own words, and his new answer to a
// decision made while he was away (OWN-14: no owner header, the same delivery). A passing problem is tried again by
// itself; a conversation that can't be reached hands them to a fresh helper of the same type.
const reaches = (m: Pick<ThreadMessage, 'owner' | 'recall'>): boolean => !!m.owner || !!m.recall
const MAX_THREAD_MESSAGES = 100
const CHECK_EVERY_MS = 4000
const MAX_SKIPPED = 20
const KEEP_SKIPPED_MS = 7 * 24 * 3600 * 1000

// ---- The request the orchestrator gets for a thread message ----

const HEAD = '[User → thread '

// `pictures`: where the pictures the user attached were saved. The orchestrator sees
// them (they go with this request as pictures) and adds their paths, so the worker
// can open them with Read (SendMessage carries only words).
export function relayPrompt(title: string, agentId: string, texts: string[], finished: boolean, pictures: string[] = []): string {
  const many = texts.length > 1
  const it = many ? 'them' : 'it'
  const one = pictures.length === 1
  const withPictures = pictures.length
    ? `The user also attached ${one ? 'a picture' : `${pictures.length} pictures`} for the worker (you can see ${one ? 'it' : 'them'} with this request). ` +
      `At the end of what you send, add ${one ? 'this line' : 'these lines'} word for word so the worker can open ${one ? 'it' : 'them'} with Read:\n` +
      pictures.map((p) => `Attached picture: ${p}`).join('\n') +
      '\n'
    : ''
  return (
    `${HEAD}"${title.replace(/"/g, "'")}"] The user wrote ${many ? 'the messages' : 'the message'} below for that worker agent, not for you. ` +
    `Pass ${it} on now with SendMessage (to: "${agentId}")${many ? ', in one message, in this order' : ''}, word for word, ` +
    `and say ${many ? 'they are' : 'it is'} from the user. ` +
    (finished ? 'The worker has finished, so this resumes it. ' : '') +
    `Only relay ${it}: don't do what ${many ? 'they ask' : 'it asks'} yourself, and don't stop or restart the worker. ` +
    `Then carry on with what you were doing.\n` +
    withPictures +
    // Relayed words carry no owner authority (src/shared/ownerWord.ts): no header look-alike goes through.
    texts.map((t) => `<message>\n${neutraliseOwnerMarks(t)}\n</message>`).join('\n')
  )
}

// The owner's words to a finished helper that couldn't be picked back up, when no fresh helper of its type
// could take them (queue toOrchestrator, docs/owner-last-word.md): the orchestrator acts on them itself.
// It goes with the owner's header; the words keep no header look-alike of their own.
export function unreachablePrompt(title: string, agentId: string, texts: string[], why: string): string {
  const many = texts.length > 1
  const it = many ? 'them' : 'it'
  const reason = String(why ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  return (
    `${HEAD}"${neutraliseOwnerMarks(title).replace(/"/g, "'")}"] The user wrote ${many ? 'the messages' : 'the message'} below to that helper (${agentId}), ` +
    `but it had finished and couldn't be picked back up${reason ? ` (${neutraliseOwnerMarks(reason)})` : ''}, and Evani.App couldn't start a fresh helper of its type to take ${it}. ` +
    `Act on ${it} yourself now: start a fresh worker to carry that helper's work on with ${it} (its task, report and changed files are on its Threads row), ` +
    `or answer the user if no work is needed.\n` +
    texts.map((t) => `<message>\n${neutraliseOwnerMarks(t)}\n</message>`).join('\n')
  )
}

// Read that request back (the chat shows it as "To thread …" with your words).
export function parseRelay(text: string): { thread: string; text: string } | null {
  if (!text.startsWith(HEAD)) return null
  const title = /^\[User → thread "([^"]*)"\]/.exec(text)?.[1]
  const messages = [...text.matchAll(/<message>\n([\s\S]*?)\n<\/message>/g)].map((m) => m[1])
  if (title === undefined || !messages.length) return null
  return { thread: title, text: messages.join('\n\n') }
}

// ---- Finding a relayed message in a worker's transcript ----
// SendMessage to a working agent shows up as an attachment line
// ({type:"attachment", attachment:{type:"queued_command", prompt, origin:{kind:"coordinator"}}});
// to a finished one, as the user message that resumes it ("The coordinator sent a message…").

const norm = (text: string) => text.replace(/\s+/g, ' ').trim()

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b: any) => (b?.type === 'text' ? String(b.text) : '')).join('\n')
  return ''
}

// What a worker received, gathered from its transcript lines. Gathering is
// repeat-safe (a set and a flag), so reading a line twice changes nothing.
export interface DeliveryLines {
  received: Set<string>
  fromOrchestrator: boolean
}

export const newDeliveryLines = (): DeliveryLines => ({ received: new Set(), fromOrchestrator: false })

// Only these lines can count, so the rest aren't JSON-parsed: a queued_command
// attachment has that word in it, and a "type":"user" line has "user" in quotes
// (Claude Code writes plain JSON.stringify output, which never escapes letters).
const mayCount = (line: string) => line.includes('queued_command') || line.includes('"user"')

export function readDeliveryLines(jsonl: string, into: DeliveryLines): void {
  for (const line of jsonl.split('\n')) {
    if (!line.trim() || !mayCount(line)) continue
    let entry: any
    try {
      entry = JSON.parse(line)
    } catch {
      continue // a line still being written
    }
    if (entry.type === 'attachment' && entry.attachment?.type === 'queued_command') {
      into.received.add(norm(textOf(entry.attachment.prompt)))
      if (entry.attachment.origin?.kind === 'coordinator') into.fromOrchestrator = true
    } else if (entry.type === 'user' && !entry.toolUseResult) {
      const text = textOf(entry.message?.content)
      if (text) into.received.add(norm(text))
      if (text.startsWith('The coordinator sent a message')) into.fromOrchestrator = true
    }
  }
}

// The ids of `messages` that the lines show were delivered. If the
// orchestrator reworded them, any message from it counts for those it has
// already relayed.
export function deliveredIds(seen: DeliveryLines, messages: Pick<ThreadMessage, 'id' | 'text' | 'state'>[]): string[] {
  const received = [...seen.received]
  return messages
    .filter((m) => {
      const wanted = norm(m.text).slice(0, 200)
      return (wanted && received.some((r) => r.includes(wanted))) || (seen.fromOrchestrator && m.state === 'relayed')
    })
    .map((m) => m.id)
}

// The ids of `messages` that the new transcript lines show were delivered.
export function findDelivered(jsonl: string, messages: Pick<ThreadMessage, 'id' | 'text' | 'state'>[]): string[] {
  const seen = newDeliveryLines()
  readDeliveryLines(jsonl, seen)
  return deliveredIds(seen, messages)
}

// ---- The queue ----

export interface ChatInfo {
  open: boolean // its chat has been opened in this app session
  connected: boolean // the orchestrator is running
  busy: boolean // mid-turn
  // Started but can't take a message yet (Claude Code starting or not signed in,
  // see chat.ts readiness): messages wait here and go once it's ready.
  starting?: boolean
}

export interface QueueDeps {
  queues(): Record<string, MessageQueue> // stored, by project id
  update(projectId: string, change: (queue: MessageQueue) => void): void
  // Run once the outbox changes made by send() are durable. A synchronous
  // consumer without a separate outbox needs no callback.
  afterStateSaved?(done: () => void): void
  chat(projectId: string): ChatInfo
  openChat(projectId: string): Promise<void>
  // A chat waiting for room to start (the session ceiling, a busy PC): start it now, for your
  // own message (chat.ts startForYou). Your message still waits here until it's ready.
  startForYou?(projectId: string): boolean
  // `byYou`: your own message (or one you chose to Send now): it goes even while a pause holds the rest.
  send(projectId: string, text: string, images: ImageAttachment[], options?: SentAs & { byYou?: boolean }): void
  // Save pictures for a worker to open (thread messages): their paths. Without it they still reach the orchestrator.
  savePictures?(images: ImageAttachment[], owner?: { projectId: string; job?: string; agentId?: string }): string[]
  // A thread's title and whether its worker is working right now.
  run(projectId: string, agentId: string): { title: string; working: boolean; paused?: boolean } | null
  direct?(projectId: string, agentId: string, messages: ThreadMessage[], current: () => boolean): Promise<DirectResult | null>
  // The owner's messages to a helper whose conversation truly can't be reached (threadDirect.ts startFresh):
  // a fresh helper of the same type starts with its notes and these messages. Resolves to the run that has
  // them now: `started` (a new run, they're on their way) or not (an unfinished run already carrying it on,
  // or the helper itself working again: they go to that one). Null: no fresh route for this helper (the
  // orchestrator gets them, toOrchestrator). Throws: none could start now (Retry stays, with the reason).
  fresh?(projectId: string, agentId: string, messages: ThreadMessage[], why: string): Promise<{ agentId: string; started: boolean } | null>
  helperLive?(projectId: string, agentId: string): boolean
  // The owner wrote to this thread (its box, the phone, a card they answered): their own deliberate step, so a thread
  // archived by anyone but them comes back (every other archive holds against background events,
  // src/shared/ownerArchive.ts). Their own archive stays, as before: only their Restore lifts it.
  restoreForOwner?(projectId: string, agentId: string): void
  // A worker's transcript: its size now, and its text from a byte offset (null
  // if not found; from the start if the file is now shorter than the offset).
  // `next`: the byte just after the last complete line in that text, where the
  // next read can start. The size may come later (a promise) when finding the file needs a look on the disk.
  transcriptSize(projectId: string, agentId: string): number | Promise<number>
  transcriptFrom(projectId: string, agentId: string, offset: number): { text: string; next: number } | null
  emit(projectId: string, queue: MessageQueue): void
  now(): number
  newId(): string
  every(ms: number, fn: () => void): () => void // returns a function that stops it
  // A message was put in the queue, or removed from it before it went (not when it's sent).
  onQueued?(projectId: string, item: QueuedMessage): void
  onRemoved?(projectId: string, item: QueuedMessage): void
  // A message was queued (or its words changed): the small model may make a title for it if it has no known shape
  // (src/main/queueTitle.ts, which decides with src/shared/queuedTitle.ts), then calls setTitle. Never held up by it: the message goes whether or not it comes.
  needsTitle?(projectId: string, item: QueuedMessage): void
  // The orchestrator is ready for more (after this queue has sent what it had): a turn ended, it
  // started, or a hold was lifted. Next steps' send line (stepSendQueueCore.ts) goes on from here.
  onReady?(projectId: string): void
  // Is this queued message (marked `check`) still needed? Called once, when it's next to go;
  // `later`: the messages queued behind it. Resolves to the reason to hold it, or null to
  // send it (if it rejects, it's sent).
  check?(projectId: string, item: QueuedMessage, later: QueuedMessage[]): Promise<string | null>
  // It was held back (show the note in the chat).
  onSkipped?(projectId: string, item: SkippedMessage): void
  // Helpers the update's wait held in this project (toolGate.ts held starts), for the held list.
  heldStarts?(projectId: string): HeldStartItem[]
  // Send now on one: let that launch through (toolGate.ts startNow) and say what to tell the
  // orchestrator, or null if it's gone. `undo`: the message couldn't go, so put it back.
  startHeld?(projectId: string, id: string): { text: string; shown: string } | null
  undoStartHeld?(id: string): void
  // Stage 5 S4 (jobs.resume on; WORKERS-107): a message to a helper that couldn't go for a passing reason (offline, usage,
  // signed out, a pause) is a wait, "Waiting for …", tried again by itself whenever that may have cleared, with no cap
  // of three tries and no Retry dead end.
  waitsForPassing?(): boolean
}

export function createQueue(d: QueueDeps) {
  let holdAll = false
  let holdExcept: string | null = null // an update on hold: this project (Evani.App's own) isn't held by holdAll
  const heldProjects = new Set<string>() // held on their own (a usage pause)
  const pausedProjects = new Set<string>() // you paused their work (workPause.ts)
  const updateHolds = (projectId?: string) => holdAll && (projectId === undefined || projectId !== holdExcept)
  const isHeld = (projectId?: string) => updateHolds(projectId) || (projectId !== undefined && (heldProjects.has(projectId) || pausedProjects.has(projectId)))
  // Your own messages go through the update's hold while it pauses (pauseControl.ts turns
  // this on); off: the restart itself (and the launch, until the resume plan has gone).
  let yoursThroughUpdate = false
  // A work or usage pause still stopping this project's work at its safe point.
  const settling = new Set<string>()
  // Is your own message held here right now? Only in those two short moments.
  const holdsYours = (projectId: string) =>
    (updateHolds(projectId) && !yoursThroughUpdate) || ((heldProjects.has(projectId) || pausedProjects.has(projectId)) && settling.has(projectId))
  const heldNow = (projectId: string, byYou: boolean) => (byYou ? holdsYours(projectId) : isHeld(projectId))
  // Where each worker's transcript had got to when a message was sent to it, by message id.
  const offsets = new Map<string, number>()
  // What each worker's transcript has shown since `from` (the earliest send
  // point of its messages on their way), read up to `offset`: each check reads
  // only the lines added since the last one. By `${projectId}\n${agentId}`.
  const scans = new Map<string, DeliveryLines & { from: number; offset: number }>()
  let stopChecking: (() => void) | null = null
  // The queued message being checked, by project: nothing else goes from that queue meanwhile.
  const checking = new Map<string, string>()
  const delivering = new Set<string>()
  const handingOff = new Set<string>()
  const handoffKey = (project: string, id: string) => JSON.stringify([project, id])

  const stored = (projectId: string): MessageQueue => d.queues()[projectId] ?? { chat: [], threads: [] }
  const heldStartsOf = (projectId: string): HeldStartItem[] => {
    try {
      return d.heldStarts?.(projectId) ?? []
    } catch {
      return []
    }
  }
  const visible = (projectId: string): MessageQueue => {
    const q = stored(projectId)
    if (!q.skipped || !handingOff.size) return q
    return { ...q, skipped: q.skipped.filter(s => !handingOff.has(handoffKey(projectId, s.id))) }
  }
  const view = (projectId: string): MessageQueue => ({
    ...visible(projectId),
    ...(heldStartsOf(projectId).length ? { heldStarts: heldStartsOf(projectId) } : {}),
    held: isHeld(projectId),
    ...(holdAll && projectId !== holdExcept
      ? { heldFor: 'update' as const }
      : heldProjects.has(projectId)
        ? { heldFor: 'usage' as const }
        : pausedProjects.has(projectId)
          ? { heldFor: 'paused' as const }
          : {}),
    ...(isHeld(projectId) && !holdsYours(projectId) ? { yoursGo: true } : {}),
    ...(checking.has(projectId) ? { checking: checking.get(projectId) } : {})
  })
  const change = (projectId: string, fn: (q: MessageQueue) => void) => {
    d.update(projectId, fn)
    d.emit(projectId, view(projectId))
  }

  // ---- The orchestrator ----

  // A message for the orchestrator. `check`: if it's queued, check it's still needed before it goes.
  // `as`: how it shows and counts when it goes (a message the update pause queued: pauseGateCore.ts).
  // `byYou`: your own (the composer, the phone, a card you confirmed): no pause holds it.
  // `owner`: the owner typed it (only the app's own boxes, the paired phone and cards say so): see SentAs.
  function send(projectId: string, text: string, images: ImageAttachment[], mode: SendMode, options: { check?: boolean; as?: SentAs; byYou?: boolean; owner?: OwnerVia } = {}): MessageQueue {
    if (options.owner) options = { ...options, as: { ...options.as, owner: options.owner } }
    const chat = d.chat(projectId)
    const byYou = !!options.byYou
    // While a queued message is being checked, it's still first in line.
    if (heldNow(projectId, byYou) || chat.starting || (mode === 'queue' && (chat.busy || checking.has(projectId)))) {
      const check = options.check && mode === 'queue'
      const item: QueuedMessage = { id: d.newId(), text, images, createdAt: d.now(), ...(check ? { check: true } : {}), ...sentAs(options.as), ...(byYou ? { byYou: true } : {}) }
      change(projectId, (q) => q.chat.push(item))
      d.onQueued?.(projectId, item)
      askTitle(projectId, item)
      // Yours, while the chat waits for room: it starts now rather than behind Evani.App's own work.
      if (byYou && chat.starting && !heldNow(projectId, true)) d.startForYou?.(projectId)
    } else {
      d.send(projectId, text, images, ...optionsOf(options.as ?? {}, byYou))
    }
    return view(projectId)
  }

  function edit(projectId: string, id: string, text: string): MessageQueue {
    if (stored(projectId).chat.find((m) => m.id === id)?.submissionId) throw Error('Use Edit on the submitted message so its history and active work stay linked.')
    change(projectId, (q) => {
      const item = q.chat.find((m) => m.id === id)
      if (item) {
        item.text = text
        delete item.title // new words, new title
      }
    })
    const edited = stored(projectId).chat.find((m) => m.id === id)
    if (edited) askTitle(projectId, edited)
    return view(projectId)
  }

  // The small model's title for a message with no known shape (the message goes whether or not it comes).
  function askTitle(projectId: string, item: QueuedMessage): void {
    try {
      d.needsTitle?.(projectId, item)
    } catch {
      // A title is only for the list: its trouble never touches the queue.
    }
  }

  // The title the small model made, on the message if it is still waiting (and still says the same).
  function setTitle(projectId: string, id: string, forText: string, title: string): boolean {
    const item = stored(projectId).chat.find((m) => m.id === id)
    if (!item || item.text !== forText || item.title) return false
    change(projectId, (q) => {
      const it = q.chat.find((m) => m.id === id)
      if (it) it.title = title
    })
    return true
  }

  // You removed a queued message: it won't be sent.
  function remove(projectId: string, id: string): MessageQueue {
    const item = stored(projectId).chat.find((m) => m.id === id)
    drop(projectId, id)
    if (item) d.onRemoved?.(projectId, item)
    if (item?.submissionId) sentRemoved(projectId, item.submissionId)
    return view(projectId)
  }

  function drop(projectId: string, id: string): void {
    change(projectId, (q) => (q.chat = q.chat.filter((m) => m.id !== id)))
  }

  // Called only by the validated sent-message controller, in this same event turn.
  function replaceSubmission(projectId: string, submissionId: string, text: string, images: ImageAttachment[]): boolean {
    if (!stored(projectId).chat.some((m) => m.submissionId === submissionId)) return false
    change(projectId, (q) => {
      const item = q.chat.find((m) => m.submissionId === submissionId)!
      item.text = text; item.images = images; item.checked = false
      item.submissionRevision = (item.submissionRevision ?? 0) + 1
    })
    return true
  }

  // Put the queued messages in this order (ids not listed keep their place at the end).
  function reorder(projectId: string, ids: string[]): MessageQueue {
    change(projectId, (q) => {
      const rank = (m: QueuedMessage) => (ids.includes(m.id) ? ids.indexOf(m.id) : ids.length)
      q.chat = q.chat.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m)
    })
    return view(projectId)
  }

  // The message queue is saved synchronously but the engine outboxes are
  // saved in the background. Move the entry to a recoverable, non-sending
  // position before dispatch. A crash on either side of send() leaves the
  // existing "Send it anyway" note, with the original attachments and scope.
  function dispatchQueued(projectId: string, item: QueuedMessage, byYou: boolean): void {
    const key = handoffKey(projectId, item.id)
    const held: SkippedMessage = {
      ...item, ...(byYou ? { byYou: true } : {}), interrupted: true, skippedAt: d.now(),
      reason: 'Delivery could not be confirmed. Check the conversation before sending again'
    }
    d.update(projectId, q => {
      q.chat = q.chat.filter(m => m.id !== item.id)
      q.skipped = [held, ...(q.skipped ?? [])]
    })
    handingOff.add(key)
    const uncertain = () => {
      handingOff.delete(key)
      d.emit(projectId, view(projectId))
      d.onSkipped?.(projectId, held)
    }
    try {
      d.send(projectId, item.text, item.images, ...optionsOf(item, byYou))
    } catch (error) {
      uncertain()
      throw error
    }
    const saved = () => {
      try {
        d.update(projectId, q => {
          q.skipped = q.skipped?.filter(s => s.id !== item.id || !s.interrupted)
          if (!q.skipped?.length) delete q.skipped
        })
        handingOff.delete(key)
      } catch {
        uncertain()
      }
    }
    if (d.afterStateSaved) d.afterStateSaved(saved)
    else saved()
    d.emit(projectId, view(projectId))
  }

  // Send one queued message now (it steers if Claude is working), even while everything is
  // held: you chose it, so it goes as yours (no pause holds it back again on its way). That
  // includes the restart itself (holdsYours): you pressed it, and the pause marks the plan
  // (pause.ts yourMessage) so the turn it starts is carried on after the restart (DECISIONS.md).
  function sendNow(projectId: string, id: string): MessageQueue {
    const item = stored(projectId).chat.find((m) => m.id === id)
    if (!item) return view(projectId)
    dispatchQueued(projectId, item, true)
    return view(projectId)
  }

  // Send now on a helper the update's wait held: you chose it, so exactly that launch goes
  // through and the orchestrator is told, at once, to start it (as yours: no pause holds it).
  // The update still waits for that helper to finish. Gone already (it started, or the wait
  // ended and it starts after the restart): nothing happens.
  async function startHeldNow(projectId: string, id: string): Promise<MessageQueue> {
    const go = d.startHeld?.(projectId, id)
    if (!go) {
      d.emit(projectId, view(projectId))
      return view(projectId)
    }
    try {
      if (!d.chat(projectId).open) await d.openChat(projectId)
      d.send(projectId, go.text, [], { auto: true, shown: go.shown, byYou: true })
    } catch (e) {
      d.undoStartHeld?.(id)
      d.emit(projectId, view(projectId))
      throw e
    }
    d.emit(projectId, view(projectId))
    return view(projectId)
  }

  // The held starts changed (one was held, started, or the wait ended): show it.
  function refresh(projectId: string): void {
    d.emit(projectId, view(projectId))
  }

  // Send the next queued message if the orchestrator is ready for it (after
  // checking it's still needed, if it's one to check).
  // While held, only your own messages go (in their order); the rest wait for the hold to lift.
  function flushChat(projectId: string): boolean {
    const held = isHeld(projectId)
    if ((held && holdsYours(projectId)) || checking.has(projectId)) return false
    const chat = d.chat(projectId)
    const all = stored(projectId).chat
    const at = held ? all.findIndex((m) => m.byYou) : 0
    if (at < 0) return false
    const next = all[at]
    const later = all.slice(at + 1)
    // While held, yours may start its orchestrator again (the pause closed it): you chose to send it.
    if (!next || !(chat.connected || (held && chat.open)) || chat.busy || chat.starting) return false
    if (next.submissionId && !sentCanDeliver(projectId, next.submissionId)) return false
    if (next.check && !next.checked && d.check) {
      const asking = { ...next } // as it is now: you may edit it meanwhile
      checking.set(projectId, next.id)
      d.emit(projectId, view(projectId))
      let asked: Promise<string | null>
      try {
        asked = d.check(projectId, asking, later)
      } catch {
        asked = Promise.resolve(null)
      }
      void asked.catch(() => null).then((reason) => checked(projectId, asking, reason))
      return false
    }
    dispatchQueued(projectId, next, !!next.byYou)
    return true
  }

  // The check is back: hold the message with the reason, or let it go.
  function checked(projectId: string, asked: QueuedMessage, reason: string | null): void {
    checking.delete(projectId)
    const now = stored(projectId).chat.find((m) => m.id === asked.id)
    // Edited meanwhile: what was checked isn't what would go, so it goes (when in doubt, send).
    if (now && reason && now.text === asked.text && (now.submissionRevision ?? 0) === (asked.submissionRevision ?? 0)) {
      if (now.submissionId) sentRemoved(projectId, now.submissionId)
      const skipped: SkippedMessage = { id: now.id, text: now.text, images: now.images, createdAt: now.createdAt, skippedAt: d.now(), reason }
      change(projectId, (q) => {
        q.chat = q.chat.filter((m) => m.id !== now.id)
        q.skipped = pruneSkipped([skipped, ...(q.skipped ?? []).filter((s) => s.id !== now.id)], d.now())
      })
      d.onSkipped?.(projectId, skipped)
    } else if (now) {
      change(projectId, (q) => {
        const m = q.chat.find((x) => x.id === asked.id)
        if (m) m.checked = true
      })
    } else d.emit(projectId, view(projectId)) // removed or sent now meanwhile
    flushChat(projectId)
  }

  // Send it anyway: back at the front of the queue exactly as it was, not checked
  // again, and sent at once if the orchestrator is ready.
  function restoreSkipped(projectId: string, id: string): MessageQueue {
    const s = visible(projectId).skipped?.find((x) => x.id === id && !x.restoredAt)
    if (!s) return view(projectId)
    if (s.interrupted && s.submissionId && !sentCanDeliver(projectId, s.submissionId)) {
      throw Error('This submission is no longer waiting in its original conversation. Check the saved chat before sending a new message.')
    }
    const item: QueuedMessage = {
      ...(s.interrupted ? { ...sentAs(s), byYou: s.byYou, submissionRevision: s.submissionRevision } : {}),
      id: d.newId(), text: s.text, images: s.images, createdAt: d.now(), checked: true
    }
    change(projectId, (q) => {
      q.chat.unshift(item)
      const kept = q.skipped?.find((x) => x.id === id)
      if (kept) kept.restoredAt = d.now()
    })
    flushChat(projectId)
    return view(projectId)
  }

  // The orchestrator is ready for its next message (a turn ended, or it started).
  function ready(projectId: string): void {
    flushChat(projectId)
    retryPassing(projectId)
    void relayWaiting(projectId).catch(() => {})
    try {
      d.onReady?.(projectId)
    } catch {
      // A listener's problem mustn't break the queue.
    }
  }

  // ---- Threads ----

  // `byYou`: typed in the thread's box (relayed even while a pause holds the rest).
  // `owner`: the owner typed it (the thread's box, or a card they answered): it carries their last word.
  // `o.recall`: the owner's new answer to a decision made while he was away (OWN-14, src/shared/awayRecall.ts): his own
  // click, so it goes like his own message and always reaches the job (tried again, a fresh helper), but with no owner
  // header: `owner` is never kept with it. `o.id`: the message's id, when the caller follows it.
  async function sendToThread(projectId: string, agentId: string, text: string, mode: SendMode, images: ImageAttachment[] = [], byYou = false, owner?: OwnerVia, o: { recall?: boolean; id?: string } = {}): Promise<MessageQueue> {
    if (o.recall) {
      byYou = true
      owner = undefined
    }
    const message: ThreadMessage = { id: o.id || d.newId(), agentId, text, mode, state: 'queued', createdAt: d.now(), ...(images.length ? { images } : {}), ...(byYou || owner ? { byYou: true } : {}), ...(owner ? { owner } : {}), ...(o.recall ? { recall: true } : {}) }
    if (byYou || owner) {
      try { d.restoreForOwner?.(projectId, agentId) } catch { /* the message still goes */ }
    }
    change(projectId, (q) => {
      q.threads.push(message)
      prune(q, d.now())
    })
    await relayWaiting(projectId, agentId)
    return view(projectId)
  }

  // Remove a thread message: cancels it if it's still queued, otherwise just
  // stops showing it.
  function removeThreadMessage(projectId: string, id: string): MessageQueue {
    offsets.delete(id)
    change(projectId, (q) => {
      const removed = q.threads.find((m) => m.id === id)
      q.threads = q.threads.filter((m) => m.id !== id)
      if (removed?.direct && removed.state === 'queued') {
        q.threadNotes = addThreadNote(q.threadNotes, { agentId: removed.agentId, title: d.run(projectId, removed.agentId)?.title || 'thread', said: removed.text, outcome: 'Chris cancelled this queued message before delivery.' })
        if (!q.threads.some((m) => m.agentId === removed.agentId && m.direct)) q.directThreads = q.directThreads?.filter((agentId) => agentId !== removed.agentId)
      }
    })
    return view(projectId)
  }

  // The owner's messages to a helper whose conversation can't be reached (docs/owner-last-word.md): a fresh
  // helper of the same type starts with its notes and these messages (QueueDeps.fresh), and they move to
  // it, with one plain line in the thread. No fresh route, or it couldn't start: they stay queued with the
  // reason and Retry, as before. Running twice for the same messages is harmless (they're moved once).
  async function carryOn(projectId: string, agentId: string, ids: string[], why: string): Promise<boolean> {
    const owners = () => stored(projectId).threads.filter((m) => ids.includes(m.id) && m.agentId === agentId && reaches(m) && m.state === 'queued')
    const all = owners()
    if (!d.fresh || !all.length) return false
    // Already handed to a fresh helper that couldn't take them either: never yet another one (no loop of
    // fresh starts); the orchestrator gets them instead.
    const again = all.filter((m) => m.freshFrom)
    const handed = again.length ? toOrchestrator(projectId, agentId, again.map((m) => m.id), why) : false
    const mine = all.filter((m) => !m.freshFrom)
    if (!mine.length) return handed
    let next: { agentId: string; started: boolean } | null = null
    try {
      next = await d.fresh(projectId, agentId, mine, why)
    } catch (e) {
      change(projectId, (q) => {
        for (const m of q.threads) if (mine.some((x) => x.id === m.id)) Object.assign(m, { waitingFor: 'retry', deliveryError: `${why} A fresh helper couldn't be started either: ${(e as Error).message}` })
      })
      return handed
    }
    // No fresh route for this helper (its kind isn't one this project starts): the orchestrator handles them.
    if (!next) return toOrchestrator(projectId, agentId, mine.map((m) => m.id), why) || handed
    // It is working again: they wait for it as usual and go when it finishes.
    if (next.agentId === agentId) {
      change(projectId, (q) => {
        for (const m of q.threads) if (mine.some((x) => x.id === m.id) && m.state === 'queued') Object.assign(m, { waitingFor: 'finish', deliveryError: undefined })
      })
      return true
    }
    const to = next
    const moved = new Set(owners().map((m) => m.id))
    if (!moved.size) return false
    const title = d.run(projectId, agentId)?.title || 'thread'
    change(projectId, (q) => {
      q.threadNotes = addThreadNote(q.threadNotes, { agentId, title, said: 'The owner wrote to this helper after it had finished.', outcome: to.started ? `It couldn't be reached (${why}), so a fresh helper (${to.agentId}) carried on with its notes and the owner's message.` : `It couldn't be reached (${why}); its message went to the helper already carrying it on (${to.agentId}).` })
      if (to.started) q.directThreads = [...new Set([...(q.directThreads ?? []), to.agentId])]
      for (const m of q.threads) if (moved.has(m.id)) {
        Object.assign(m, { agentId: to.agentId, freshFrom: agentId, waitingFor: undefined, deliveryError: undefined, autoRetries: undefined })
        if (to.started) {
          Object.assign(m, { state: 'sent', sentAt: d.now(), resumed: true, direct: true })
          if (m.images?.length) { m.pictures = m.images.length; delete m.images }
        }
      }
    })
    if (!to.started) void relayWaiting(projectId, to.agentId).catch(() => {})
    return true
  }

  // The owner's words to a helper no fresh helper can take (docs/owner-last-word.md): the orchestrator gets
  // them, with the owner's header, to act on itself, through the chat queue (it waits for a busy turn and
  // for holds like any message you send). Their thread shows they went to the orchestrator.
  function toOrchestrator(projectId: string, agentId: string, ids: string[], why: string): boolean {
    const run = d.run(projectId, agentId)
    if (run?.working) return false
    const mine = stored(projectId).threads.filter((m) => ids.includes(m.id) && m.agentId === agentId && reaches(m) && m.state === 'queued')
    if (!mine.length) return false
    const title = run?.title || 'thread'
    const texts = mine.map((m) => m.text)
    // The owner's header only when every one is his own words: a recalled answer (OWN-14) never gets it.
    const owner = mine.every((m) => m.owner) ? mine[0].owner : undefined
    send(projectId, unreachablePrompt(title, agentId, texts, why), mine.flatMap((m) => m.images ?? []), 'queue', { byYou: true, ...(owner ? { owner } : {}), as: { thread: title, shown: texts.join('\n\n') } })
    const moved = new Set(mine.map((m) => m.id))
    change(projectId, (q) => {
      for (const m of q.threads) if (moved.has(m.id)) {
        Object.assign(m, { state: 'delivered', sentAt: d.now(), deliveredAt: d.now(), direct: true, toOrchestrator: true, waitingFor: undefined, deliveryError: undefined, autoRetries: undefined })
        if (m.images?.length) { m.pictures = m.images.length; delete m.images }
      }
    })
    return true
  }

  // A passing problem (a usage limit, signed out, offline, Evani.App pausing) with the owner's message to a
  // helper: tried again by itself when the orchestrator is ready or a helper ends, up to three times; then
  // Retry stays (a plain reason on the message).
  const AUTO_RETRIES = 3
  const canRetryPassing = (m: ThreadMessage, cap: number) => reaches(m) && m.state === 'queued' && m.waitingFor === 'retry'
    && !!m.deliveryError && (m.autoRetries ?? 0) < cap && deliveryFailureKind(m.deliveryError) === 'transient'
  function retryPassing(projectId: string): void {
    const cap = d.waitsForPassing?.() ? Infinity : AUTO_RETRIES
    const due = stored(projectId).threads.filter((m) => canRetryPassing(m, cap))
    if (!due.length) return
    change(projectId, (q) => {
      for (const m of q.threads) if (due.some((x) => x.id === m.id)) { m.autoRetries = (m.autoRetries ?? 0) + 1; delete m.waitingFor }
    })
    for (const agentId of new Set(due.map((m) => m.agentId))) void relayWaiting(projectId, agentId).catch(() => {})
  }

  // A helper's continuation the Claude bundle held for room ("No account in your Claude bundle…", or
  // "Checking availability…" while usage or a sign-in was still being checked): the hold promises it
  // carries on by itself, whoever sent it (a thread restart from the orchestrator too, not only your own
  // words). Tried again once its project's bundle has room (bundleFallback.ts recheckBundleFallbacks), at
  // most once in ROOM_RETRY_MS each, so a hold that comes straight back can't repeat on every look.
  // (2026-10-25: four Broadside3D restarts held at start-up stayed "Queued" with Retry.)
  const ROOM_RETRY_MS = 5 * 60_000
  const roomTried = new Map<string, number>()
  const roomHeldNow = (m: ThreadMessage) => m.state === 'queued' && m.waitingFor === 'retry' && !!m.deliveryError
    && (m.deliveryError.startsWith(BUNDLE_HOLD_PREFIX) || m.deliveryError.startsWith(BUNDLE_CHECK_PREFIX))
  // Only fresh input or a retry the queue can actually deliver should wake a
  // session after an update. A manual Retry stays on the thread, unchanged.
  function resumeMessageCount(projectId: string): number {
    const q = stored(projectId)
    const cap = d.waitsForPassing?.() ? Infinity : AUTO_RETRIES
    // A project the owner paused has its own resume plan. Its automatic
    // messages wait for that plan, while explicit user input can still go.
    const paused = pausedProjects.has(projectId)
    let count = paused ? q.chat.filter(m => m.byYou).length : q.chat.length
    for (const m of q.threads) {
      if (paused && !m.byYou) continue
      if (m.state === 'queued' && (m.waitingFor !== 'retry' || roomHeldNow(m) || canRetryPassing(m, cap))) count++
    }
    return count
  }
  function resumeMessageCounts(): Record<string, number> {
    return Object.fromEntries(Object.keys(d.queues()).map(id => [id, resumeMessageCount(id)]))
  }
  function roomHeldProjects(): string[] {
    return Object.keys(d.queues()).filter((id) => stored(id).threads.some(roomHeldNow))
  }
  function retryRoomHeld(projectId: string): number {
    const now = d.now()
    const due = stored(projectId).threads.filter((m) => roomHeldNow(m) && now - (roomTried.get(m.id) ?? -Infinity) >= ROOM_RETRY_MS)
    if (!due.length) return 0
    for (const m of due) roomTried.set(m.id, now)
    change(projectId, (q) => {
      for (const m of q.threads) if (due.some((x) => x.id === m.id)) { delete m.waitingFor; delete m.deliveryError }
    })
    for (const agentId of new Set(due.map((m) => m.agentId))) void relayWaiting(projectId, agentId).catch(() => {})
    return due.length
  }

  // Relay the thread messages that can go now: steers at once, queued ones once
  // their worker isn't working. While held, only your own go.
  async function relayWaiting(projectId: string, onlyAgent?: string): Promise<void> {
    const held = isHeld(projectId)
    if (held && holdsYours(projectId) && !d.direct) return
    const due = stored(projectId).threads.filter((m) => m.state === 'queued' && m.waitingFor !== 'retry' && (!onlyAgent || m.agentId === onlyAgent) && (m.byYou || (!held && !d.run(projectId, m.agentId)?.paused)))
    for (const agentId of [...new Set(due.map((m) => m.agentId))]) {
      const deliveryKey = `${projectId}\n${agentId}`
      if (delivering.has(deliveryKey)) continue
      const run = d.run(projectId, agentId)
      const working = !!run?.working
      let go = due.filter((m) => m.agentId === agentId && (!!d.direct || m.mode === 'steer' || !working))
      if (!go.length) continue
      if (d.direct) {
        delivering.add(deliveryKey)
        try {
          const result = await d.direct(projectId, agentId, go, () => go.every((sent) => stored(projectId).threads.some((m) => m.id === sent.id && m.state === 'queued')))
          if (result) {
            const ids = new Set(go.map((m) => m.id))
            change(projectId, (q) => {
              q.directThreads = [...new Set([...(q.directThreads ?? []), agentId])]
              for (const m of q.threads) if (ids.has(m.id)) {
                if (!m.direct) q.threadNotes = addThreadNote(q.threadNotes, { agentId, title: run?.title || 'thread', said: m.text, outcome: result.state === 'queued' ? (result.reason === 'step' ? 'Queued for its next tool step.' : 'Queued until it finishes, then resumed directly.') : 'Sent directly.' })
                Object.assign(m, { direct: true, state: result.state, resumed: result.resumed, waitingFor: result.state === 'queued' ? (result.reason === 'step' ? 'step' : 'finish') : undefined, deliveryError: undefined, ...(result.state === 'sent' ? { sentAt: d.now() } : {}) })
              }
            })
            continue
          }
        } catch (e) {
          // Keep the original, attachments included, with a visible retry reason.
          const raw = (e as Error).message
          // Stage 5 S4: a passing problem reads as the wait it is ("Waiting for the internet: it sends itself …").
          const wait = d.waitsForPassing?.() && deliveryFailureKind(raw) === 'transient' ? deliveryWait(raw) : null
          const why = wait && !raw.includes(wait) ? `${raw} ${wait}` : raw
          change(projectId, (q) => {
            for (const m of q.threads) if (go.some((x) => x.id === m.id)) {
              if (!m.direct) q.threadNotes = addThreadNote(q.threadNotes, { agentId, title: run?.title || 'thread', said: m.text, outcome: `Queued: ${why}` })
              Object.assign(m, { direct: true, waitingFor: 'retry', deliveryError: why })
            }
          })
          // The owner's words always reach a helper: a passing problem is tried again by itself; a
          // conversation that can't be reached goes to a fresh helper of the same type (carryOn).
          const owners = go.filter(reaches).map((m) => m.id)
          if (owners.length && deliveryFailureKind(why) === 'unreachable') await carryOn(projectId, agentId, owners, why)
          continue
        } finally {
          delivering.delete(deliveryKey)
          if (stored(projectId).threads.some((m) => m.agentId === agentId && m.state === 'queued' && m.waitingFor !== 'retry' && (m.byYou || (!isHeld(projectId) && !d.run(projectId, agentId)?.paused)) && !go.some((old) => old.id === m.id))) void relayWaiting(projectId, agentId).catch(() => {})
        }
      }
      go = go.filter((m) => m.mode === 'steer' || !working)
      if (!go.length) continue
      if (!d.chat(projectId).open) await d.openChat(projectId)
      const sized = d.transcriptSize(projectId, agentId)
      const size = typeof sized === 'number' ? sized : await sized
      if (typeof sized !== 'number') {
        // Its transcript was looked for off the main thread (queueControl.ts): send only what is still waiting, since
        // another pass may have sent it meanwhile.
        go = go.filter((m) => stored(projectId).threads.some((x) => x.id === m.id && x.state === 'queued'))
        if (!go.length) continue
      }
      const title = run?.title || 'thread'
      const texts = go.map((m) => neutraliseOwnerMarks(m.text))
      // Pictures go to the orchestrator as pictures, and are saved as files for the worker.
      const images = go.flatMap((m) => m.images ?? [])
      let pictures: string[] = []
      if (images.length && d.savePictures) {
        try {
          pictures = d.savePictures(images, { projectId, agentId })
        } catch {
          // Not saved: the orchestrator still sees them and can describe them to the worker.
        }
      }
      const byYou = go.every((m) => m.byYou)
      d.send(projectId, relayPrompt(title, agentId, texts, !working, pictures), images, { thread: title, shown: texts.join('\n\n'), ...(byYou ? { byYou: true } : {}) })
      const ids = new Set(go.map((m) => m.id))
      for (const id of ids) offsets.set(id, size)
      change(projectId, (q) => {
        // Sent: its pictures needn't be kept here any more (the chat keeps its own copy); the count stays.
        for (const m of q.threads)
          if (ids.has(m.id)) {
            Object.assign(m, { state: 'sent', sentAt: d.now(), ...(working ? {} : { resumed: true }) })
            if (m.images?.length) {
              m.pictures = m.images.length
              delete m.images
            }
          }
      })
    }
    watchDelivery()
  }

  // Harness-only delivery to the addressed Claude helper, at its next tool step.
  function takeThreadInput(projectId: string, agentId: string): string | null {
    const mine = stored(projectId).threads.filter((m) => m.agentId === agentId && m.direct && m.state === 'queued' && m.mode === 'steer' && m.waitingFor === 'step' && (m.byYou || (!isHeld(projectId) && !d.run(projectId, agentId)?.paused)))
    if (!mine.length) return null
    const images = mine.flatMap((m) => m.images ?? [])
    let pictures: string[] | undefined
    try { pictures = images.length ? d.savePictures?.(images, { projectId, agentId }) : [] } catch (e) {
      change(projectId, (q) => {
        for (const m of q.threads) if (mine.some((x) => x.id === m.id)) Object.assign(m, { waitingFor: 'retry', deliveryError: `Pictures could not be saved: ${(e as Error).message}` })
      })
      return null
    }
    if (images.length && pictures?.length !== images.length) {
      change(projectId, (q) => { for (const m of q.threads) if (mine.some((x) => x.id === m.id)) Object.assign(m, { waitingFor: 'retry', deliveryError: 'Pictures could not be saved. Retry this message.' }) })
      return null
    }
    const text = directInputText(mine, pictures)
    const ids = new Set(mine.map((m) => m.id))
    change(projectId, (q) => {
      for (const m of q.threads) if (ids.has(m.id)) {
        Object.assign(m, { state: 'delivered', sentAt: d.now(), deliveredAt: d.now(), waitingFor: undefined })
        if (m.images?.length) { m.pictures = m.images.length; delete m.images }
      }
    })
    return text
  }

  function acknowledgeThread(projectId: string, agentId: string): void {
    change(projectId, (q) => {
      for (const m of q.threads) if (m.agentId === agentId && m.direct && m.state === 'sent') {
        Object.assign(m, { state: 'delivered', deliveredAt: d.now() })
        if (m.images?.length) { m.pictures = m.images.length; delete m.images }
      }
    })
  }

  function helperFinished(projectId: string, agentId: string, outcome: string): boolean {
    const mine = stored(projectId).threads.filter((m) => m.agentId === agentId && m.direct)
    if (!mine.length && !stored(projectId).directThreads?.includes(agentId)) return false
    // Never confirmed (it ended before taking them in): the owner's ones go to a fresh helper below.
    const unconfirmed = mine.filter((m) => m.state === 'sent').map((m) => m.id)
    change(projectId, (q) => {
      q.directThreads = q.directThreads?.filter((id) => id !== agentId)
      q.threadNotes = addThreadNote(q.threadNotes, { agentId, title: d.run(projectId, agentId)?.title || 'thread', said: 'The direct exchange continued.', outcome: outcome || 'The helper ended without a reply.' })
      for (const m of q.threads) if (m.agentId === agentId && m.direct && m.state === 'sent') Object.assign(m, { state: 'queued', waitingFor: 'retry', deliveryError: outcome === FINISHED_HELPER_NOTICE ? FINISHED_HELPER_NOTICE : `The helper could not confirm receipt: ${outcome || 'it ended without a reply'}. Retry your message.` })
    })
    // The owner's words always reach a helper (docs/owner-last-word.md): a resumed helper that couldn't take
    // them (its conversation exited at once) hands them to a fresh helper with its notes; a passing problem
    // is tried again by itself.
    const owners = stored(projectId).threads.filter((m) => unconfirmed.includes(m.id) && reaches(m) && m.state === 'queued').map((m) => m.id)
    if (owners.length && deliveryFailureKind(outcome) === 'unreachable') void carryOn(projectId, agentId, owners, outcome || 'it ended without a reply').catch(() => {})
    retryPassing(projectId)
    if (!mine.some((m) => m.waitingFor === 'retry')) void relayWaiting(projectId, agentId).catch(() => {})
    return true
  }

  function takeThreadNotes(projectId: string): string | null {
    const text = threadNotesText(stored(projectId).threadNotes)
    if (text) change(projectId, (q) => { delete q.threadNotes })
    return text
  }

  // `followUp`: the owner's "Start a follow-up job" on his message that couldn't pick its helper back up (ThreadComposer.tsx):
  // a fresh helper of the same type starts with its notes, its open plan steps and his message (carryOn), or, when none
  // can, the orchestrator gets it. Only his own words (or a recalled answer) have it; anything else is a plain Retry.
  async function retryThreadMessage(projectId: string, id: string, followUp = false): Promise<MessageQueue> {
    const m = stored(projectId).threads.find((m) => m.id === id && m.state === 'queued')
    if (m && followUp && reaches(m) && (await carryOn(projectId, m.agentId, [m.id], m.deliveryError || 'the owner asked for a follow-up job'))) return view(projectId)
    if (m) {
      change(projectId, (q) => { const retry = q.threads.find((m) => m.id === id); if (retry) { delete retry.waitingFor; delete retry.deliveryError } })
      await relayWaiting(projectId, m.agentId)
    }
    return view(projectId)
  }

  // Mark messages the worker has received.
  function checkDelivered(projectId: string, onlyAgent?: string): void {
    const pending = stored(projectId).threads.filter(
      (m) => !m.direct && (m.state === 'sent' || m.state === 'relayed') && (!onlyAgent || m.agentId === onlyAgent)
    )
    const found = new Set<string>()
    for (const agentId of [...new Set(pending.map((m) => m.agentId))]) {
      const mine = pending.filter((m) => m.agentId === agentId)
      const from = Math.min(...mine.map((m) => offsets.get(m.id) ?? 0))
      const key = `${projectId}\n${agentId}`
      const fresh = () => ({ ...newDeliveryLines(), from, offset: from })
      let scan = scans.get(key)
      // Checked from a new point (the earliest message went or was removed): start again from there.
      if (!scan || scan.from !== from) scans.set(key, (scan = fresh()))
      let read = d.transcriptFrom(projectId, agentId, scan.offset)
      if (read && read.next < scan.offset) {
        // The file was replaced by a shorter one: read it again from the send point.
        scans.set(key, (scan = fresh()))
        read = d.transcriptFrom(projectId, agentId, from)
      }
      if (!read) continue
      if (read.text) readDeliveryLines(read.text, scan)
      scan.offset = Math.max(scan.offset, read.next)
      const ids = deliveredIds(scan, mine)
      for (const id of ids) found.add(id)
      if (ids.length === mine.length) scans.delete(key)
    }
    if (!found.size) return
    change(projectId, (q) => {
      for (const m of q.threads) if (found.has(m.id)) Object.assign(m, { state: 'delivered', deliveredAt: d.now() })
    })
    for (const id of found) offsets.delete(id)
  }

  const undelivered = () =>
    Object.entries(d.queues()).filter(([, q]) => q.threads.some((m) => !m.direct && (m.state === 'sent' || m.state === 'relayed')))

  // Check transcripts every few seconds while something is on its way.
  function watchDelivery(): void {
    if (stopChecking || !undelivered().length) return
    stopChecking = d.every(CHECK_EVERY_MS, () => {
      for (const [projectId] of undelivered()) checkDelivered(projectId)
      if (!undelivered().length) {
        stopChecking?.()
        stopChecking = null
        scans.clear()
      }
    })
  }

  // A Claude Code hook event (see activity.ts), after Threads has applied it.
  function onHook(projectId: string, event: string, input: any): void {
    const agentId: string | undefined = input?.agent_id
    if (event === 'PreToolUse' && !agentId && input?.tool_name === 'SendMessage') {
      // The orchestrator passing a message on.
      const to = String(input.tool_input?.to ?? '')
      const relayed = stored(projectId).threads.some((m) => m.state === 'sent' && to.includes(m.agentId))
      if (relayed) {
        change(projectId, (q) => {
          for (const m of q.threads) if (m.state === 'sent' && to.includes(m.agentId)) Object.assign(m, { state: 'relayed', relayedAt: d.now() })
        })
      }
    }
    if (!agentId) return
    // Queued messages go once their worker finishes.
    if (event === 'SubagentStop' && !d.helperLive?.(projectId, agentId)) {
      if (!helperFinished(projectId, agentId, String(input.last_assistant_message ?? ''))) void relayWaiting(projectId, agentId).catch(() => {})
    }
    checkDelivered(projectId, agentId)
  }

  // ---- Holding everything ----

  function setHoldAll(on: boolean): void {
    if (holdAll === on) return
    holdAll = on
    for (const projectId of Object.keys(d.queues())) {
      d.emit(projectId, view(projectId))
      if (!on) ready(projectId)
    }
  }

  // An update on hold (pause.ts): while everything is held, this project still sends. null: none.
  function setHoldExcept(projectId: string | null): void {
    if (holdExcept === projectId) return
    const before = holdExcept
    holdExcept = projectId
    for (const id of [before, projectId]) {
      if (!id) continue
      d.emit(id, view(id))
      if (!isHeld(id)) ready(id)
    }
  }

  // Hold (or release) some projects only. Released ones get their next message when ready.
  function setHoldProjects(projectIds: string[], on: boolean): void {
    for (const projectId of projectIds) {
      if (on === heldProjects.has(projectId)) continue
      if (on) heldProjects.add(projectId)
      else heldProjects.delete(projectId)
      d.emit(projectId, view(projectId))
      if (!on) ready(projectId)
    }
  }

  // You paused (or resumed) a project's work: its messages wait until Resume.
  function setPausedProject(projectId: string, on: boolean): void {
    if (on === pausedProjects.has(projectId)) return
    if (on) pausedProjects.add(projectId)
    else pausedProjects.delete(projectId)
    d.emit(projectId, view(projectId))
    if (!on) ready(projectId)
  }

  // The update's pause lets your own messages through (on), or the restart itself holds them too (off).
  function setYoursThroughUpdate(on: boolean): void {
    if (yoursThroughUpdate === on) return
    yoursThroughUpdate = on
    recheck()
  }

  // A work or usage pause is (or is no longer) still stopping these projects' work.
  function setSettling(projectIds: string[], on: boolean): void {
    const changed = projectIds.filter((id) => on !== settling.has(id))
    for (const id of changed) {
      if (on) settling.add(id)
      else settling.delete(id)
    }
    if (changed.length) recheck(changed)
  }

  // A hold changed what may go: show it, and send your own messages that may go now.
  function recheck(projectIds = Object.keys(d.queues())): void {
    for (const projectId of projectIds) {
      d.emit(projectId, view(projectId))
      if (!isHeld(projectId) || holdsYours(projectId)) continue
      if (!d.chat(projectId).open && stored(projectId).chat.some((m) => m.byYou)) {
        void d.openChat(projectId).then(() => flushChat(projectId), () => {})
      } else flushChat(projectId)
      void relayWaiting(projectId).catch(() => {})
    }
  }

  function getQueues(): Record<string, MessageQueue> {
    return Object.fromEntries(Object.keys(d.queues()).map((id) => [id, view(id)]))
  }

  // An interrupted direct resume must be visible and retryable after restart.
  // Do not blindly replay it: the helper may have consumed it before the crash.
  for (const [projectId, q] of Object.entries(d.queues())) {
    if (q.threads.some((m) => m.direct && m.state === 'sent')) change(projectId, (stored) => {
      for (const m of stored.threads) if (m.direct && m.state === 'sent') Object.assign(m, { state: 'queued', waitingFor: 'retry', deliveryError: 'Delivery was interrupted by a restart. Retry this message if the helper did not receive it.' })
    })
  }
  // Pick up anything that was on its way before a restart.
  watchDelivery()

  return {
    send,
    edit,
    setTitle,
    askTitle,
    replaceSubmission,
    remove,
    reorder,
    sendNow,
    startHeldNow,
    refresh,
    restoreSkipped,
    ready,
    sendToThread,
    removeThreadMessage,
    retryThreadMessage,
    resumeMessageCount,
    resumeMessageCounts,
    roomHeldProjects,
    retryRoomHeld,
    // Stage 5 S4: the waiting owner's messages tried again (the resume engine's sweep, while jobs.resume is on).
    retryWaiting: retryPassing,
    takeThreadInput,
    acknowledgeThread,
    helperFinished,
    takeThreadNotes,
    resumeThreads: (projectId: string) => relayWaiting(projectId),
    onHook,
    setHoldAll,
    setHoldProjects,
    setHoldExcept,
    setPausedProject,
    setYoursThroughUpdate,
    setSettling,
    // Everything held (no project), or this project held.
    isHeld,
    // A message to this worker is being delivered right now (a queued one waits for it to finish).
    delivering: (projectId: string, agentId: string): boolean => delivering.has(`${projectId}\n${agentId}`),
    getQueue: view,
    getQueues
  }
}

// Drop delivered thread messages after a day, and keep the list short.
function prune(q: MessageQueue, now: number): void {
  q.threads = q.threads.filter((m) => m.state !== 'delivered' || now - (m.deliveredAt ?? now) < KEEP_DELIVERED_MS)
  const terminal = q.threads.filter((m) => m.state === 'delivered').slice(-MAX_THREAD_MESSAGES)
  const keep = new Set(terminal.map((m) => m.id))
  q.threads = q.threads.filter((m) => m.state !== 'delivered' || keep.has(m.id))
}

// Held messages: the latest few, for a week (a day once sent anyway).
function pruneSkipped(list: SkippedMessage[], now: number): SkippedMessage[] {
  let ordinary = 0
  return list.filter((s) => {
    if (s.interrupted && !s.restoredAt) return true
    if (now - (s.restoredAt ?? s.skippedAt) >= (s.restoredAt ? KEEP_DELIVERED_MS : KEEP_SKIPPED_MS)) return false
    return ++ordinary <= MAX_SKIPPED
  })
}

export type MessageQueueController = ReturnType<typeof createQueue>
