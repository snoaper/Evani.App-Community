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
// without Electron (tests/messageQueue.test.mjs). queueControl.ts wires it up.
import { randomUUID } from 'node:crypto'
import type { HeldStartItem, ImageAttachment, MessageQueue, QueuedMessage, SendMode, SkippedMessage, ThreadMessage, ThreadReceipt } from '../shared/types'
import { acknowledge, awaitingReceipt, complete, DeliveryRefused, forgetPictures, matches, reserve, UNCERTAIN_DELIVERY, type ThreadAttempt } from './threadReceiptCore.ts'
import { addThreadNote, deliveryFailureKind, directInputText, threadNotesText, type DirectResult } from './threadDirectCore.ts'
import { deliveryWait } from '../shared/jobResume.ts'
import { neutraliseOwnerMarks, type OwnerVia } from '../shared/ownerWord.ts'
import { sentRemoved, sentCanDeliver } from './sentMessageBridge.ts'
import { BUNDLE_CHECK_PREFIX, BUNDLE_HOLD_PREFIX } from '../shared/claudePlacement.ts'

const KEEP_DELIVERED_MS = 24 * 3600 * 1000

// How a message the update pause queued shows and counts when it goes (QueuedMessage.shown/auto/thread).
// `owner`: the owner typed it (src/shared/ownerWord.ts): it reaches the orchestrator with the owner-message header.
export type SentAs = { shown?: string; auto?: boolean; thread?: string; workerModelJob?: string; continueWorkerModelJob?: boolean; recoveryOf?: string; qqTaskId?: string; continueQQTask?: boolean; submissionId?: string; owner?: OwnerVia }
type SendOptions = { check?: boolean; as?: SentAs; byYou?: boolean; owner?: OwnerVia }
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
  updateAsync?(projectId: string, change: (queue: MessageQueue) => void): Promise<unknown>
  saving?(projectId: string): Promise<void> | undefined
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
  run(projectId: string, agentId: string): { title: string; working: boolean; paused?: boolean; stoppedAt?: number } | null
  direct?(projectId: string, agentId: string, messages: ThreadMessage[], current: () => boolean, attempt: ThreadAttempt): Promise<DirectResult | null>
  // The owner's messages to a helper whose conversation truly can't be reached (threadDirect.ts startFresh):
  // a fresh helper of the same type starts with its notes and these messages. Resolves to the run that has
  // them now: `started` (a new run, they're on their way) or not (an unfinished run already carrying it on,
  // or the helper itself working again: they go to that one). Null: no fresh route for this helper (the
  // orchestrator gets them, toOrchestrator). Throws: none could start now (Retry stays, with the reason).
  fresh?(projectId: string, agentId: string, messages: ThreadMessage[], why: string, attempt: ThreadAttempt): Promise<{ agentId: string; started: boolean } | null>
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
  const waking = new Set<string>()
  const delivering = new Set<string>()
  const activeAttempts = new Set<string>()
  const removing = new Set<string>()
  const retrying = new Set<string>()
  const finishedDuringDelivery = new Set<string>()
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
    let q = stored(projectId)
    if (activeAttempts.size) q = { ...q, threads: q.threads.map(m => {
      if (!m.receipt || !activeAttempts.has(m.receipt.id) || m.state !== 'queued') return m
      const { waitingFor, deliveryError, ...preparing } = m
      return preparing
    }) }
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
  const notify = (projectId: string) => {
    try { d.emit(projectId, view(projectId)) } catch { /* A closed window cannot undo an accepted message. */ }
  }
  const change = (projectId: string, fn: (q: MessageQueue) => void) => {
    d.update(projectId, fn)
    notify(projectId)
  }
  const save = async (projectId: string, fn: (q: MessageQueue) => void) => {
    if (d.updateAsync) await d.updateAsync(projectId, fn)
    else d.update(projectId, fn)
  }
  const changeAsync = async (projectId: string, fn: (q: MessageQueue) => void) => {
    await save(projectId, fn)
    notify(projectId)
  }

  // ---- The orchestrator ----

  // A message for the orchestrator. `check`: if it's queued, check it's still needed before it goes.
  // `as`: how it shows and counts when it goes (a message the update pause queued: pauseGateCore.ts).
  // `byYou`: your own (the composer, the phone, a card you confirmed): no pause holds it.
  // `owner`: the owner typed it (only the app's own boxes, the paired phone and cards say so): see SentAs.
  function sendOrPrepare(projectId: string, text: string, images: ImageAttachment[], mode: SendMode, options: SendOptions) {
    if (options.owner) options = { ...options, as: { ...options.as, owner: options.owner } }
    const chat = d.chat(projectId)
    const byYou = !!options.byYou
    if (!heldNow(projectId, byYou) && !chat.starting && !(mode === 'queue' && (chat.busy || checking.has(projectId)))) {
      d.send(projectId, text, images, ...optionsOf(options.as ?? {}, byYou))
      return null
    }
    const check = options.check && mode === 'queue'
    const item: QueuedMessage = { id: d.newId(), text, images, createdAt: d.now(), ...(check ? { check: true } : {}), ...sentAs(options.as), ...(byYou ? { byYou: true } : {}) }
    return item
  }

  function queued(projectId: string, item: QueuedMessage) {
    d.onQueued?.(projectId, item)
    askTitle(projectId, item)
    if (item.byYou && d.chat(projectId).starting && !heldNow(projectId, true)) d.startForYou?.(projectId)
  }

  // Existing synchronous engine callbacks can enqueue a notice in their
  // current turn. Interactive callers wait asynchronously for the same commit.
  function send(projectId: string, text: string, images: ImageAttachment[], mode: SendMode, options: SendOptions = {}): MessageQueue {
    const item = sendOrPrepare(projectId, text, images, mode, options)
    if (item) {
      change(projectId, q => q.chat.push(item))
      queued(projectId, item)
    }
    return view(projectId)
  }

  async function submit(projectId: string, text: string, images: ImageAttachment[], mode: SendMode, options: SendOptions = {}): Promise<MessageQueue> {
    const item = sendOrPrepare(projectId, text, images, mode, options)
    if (item) {
      await changeAsync(projectId, q => q.chat.push(item))
      queued(projectId, item)
    }
    return view(projectId)
  }

  async function edit(projectId: string, id: string, text: string): Promise<MessageQueue> {
    await changeAsync(projectId, q => {
      const item = q.chat.find(m => m.id === id)
      if (item?.submissionId) throw Error('Use Edit on the submitted message so its history and active work stay linked.')
      if (item) {
        item.text = text
        delete item.title
      }
    })
    const edited = stored(projectId).chat.find(m => m.id === id)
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
  async function setTitle(projectId: string, id: string, forText: string, title: string): Promise<void> {
    const item = stored(projectId).chat.find((m) => m.id === id)
    if (!item || item.text !== forText || item.title) return
    await changeAsync(projectId, (q) => {
      const it = q.chat.find((m) => m.id === id)
      if (it?.text === forText && !it.title) it.title = title
    })
  }

  // You removed a queued message: it won't be sent.
  function remove(projectId: string, id: string): MessageQueue {
    const item = stored(projectId).chat.find((m) => m.id === id)
    drop(projectId, id)
    if (item) d.onRemoved?.(projectId, item)
    if (item?.submissionId) sentRemoved(projectId, item.submissionId)
    return view(projectId)
  }

  async function removeQueued(projectId: string, id: string): Promise<MessageQueue> {
    if (handingOff.has(handoffKey(projectId, id))) throw Error('This message is already being sent. Check the conversation.')
    let item: QueuedMessage | undefined
    await changeAsync(projectId, q => {
      item = q.chat.find(m => m.id === id)
      q.chat = q.chat.filter(m => m.id !== id)
    })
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
  async function reorder(projectId: string, ids: string[]): Promise<MessageQueue> {
    const rank = new Map<string, number>()
    for (const id of ids) if (!rank.has(id)) rank.set(id, rank.size)
    await changeAsync(projectId, q => {
      q.chat.sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size))
    })
    return view(projectId)
  }

  // The reservation is the boundary between the queue and the engine
  // outbox. Both stores save in the background. Keep an interrupted item
  // hidden until that particular outbox save has succeeded or failed.
  async function dispatchQueued(projectId: string, item: QueuedMessage, force: boolean): Promise<void> {
    const key = handoffKey(projectId, item.id)
    if (handingOff.has(key)) return
    const byYou = force || !!item.byYou
    const held: SkippedMessage = {
      ...item, ...(byYou ? { byYou: true } : {}), interrupted: true, skippedAt: d.now(),
      reason: 'Delivery could not be confirmed. Check the conversation before sending again'
    }
    handingOff.add(key)
    let at = -1
    try {
      await save(projectId, q => {
        at = q.chat.findIndex(m => m.id === item.id)
        const current = q.chat[at]
        if (!current || current.text !== item.text || current.submissionRevision !== item.submissionRevision) {
          throw Error('This queued message changed before delivery.')
        }
        q.chat.splice(at, 1)
        q.skipped = [held, ...(q.skipped ?? [])]
      })
    } catch (e) {
      handingOff.delete(key)
      throw e
    }
    const uncertain = () => {
      handingOff.delete(key)
      notify(projectId)
      try { d.onSkipped?.(projectId, held) } catch { /* the queue still shows the recovery action */ }
    }
    try {
      const chat = d.chat(projectId)
      if (item.submissionId && !sentCanDeliver(projectId, item.submissionId)) {
        throw Error('The saved submission is no longer waiting in this conversation. Check it before retrying.')
      }
      if (!force && (heldNow(projectId, byYou) || chat.starting || chat.busy || !(chat.connected || (isHeld(projectId) && chat.open)))) {
        // A hold arrived during the write. Nothing has left this process yet.
        await save(projectId, q => {
          q.skipped = q.skipped?.filter(s => s.id !== item.id || !s.interrupted)
          if (!q.skipped?.length) delete q.skipped
          q.chat.splice(at, 0, item)
        })
        handingOff.delete(key)
        notify(projectId)
        return
      }
      d.send(projectId, item.text, item.images, ...optionsOf(item, byYou))
    } catch (error) {
      uncertain()
      throw error
    }
    const saved = async () => {
      try {
        await save(projectId, q => {
          q.skipped = q.skipped?.filter(s => s.id !== item.id || !s.interrupted)
          if (!q.skipped?.length) delete q.skipped
        })
        handingOff.delete(key)
      } catch {
        uncertain()
      }
    }
    if (d.afterStateSaved) {
      try { d.afterStateSaved(() => { void saved() }) } catch { uncertain() }
    } else await saved()
    notify(projectId)
  }

  // Send now is an explicit choice, including during an update hold.
  async function sendNow(projectId: string, id: string): Promise<MessageQueue> {
    const key = handoffKey(projectId, id)
    if (handingOff.has(key)) return view(projectId)
    let pending
    while ((pending = d.saving?.(projectId))) await pending
    const item = stored(projectId).chat.find(m => m.id === id)
    if (item) await dispatchQueued(projectId, item, true)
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
  async function flushChat(projectId: string): Promise<boolean> {
    let pending
    while ((pending = d.saving?.(projectId))) await pending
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
      void asked.catch(() => null).then((reason) => checked(projectId, asking, reason)).catch(() => notify(projectId))
      return false
    }
    await dispatchQueued(projectId, next, false)
    return true
  }

  // Decide against the latest committed wording in the same transaction.
  async function checked(projectId: string, asked: QueuedMessage, reason: string | null): Promise<void> {
    let skipped: SkippedMessage | undefined
    try {
      await save(projectId, q => {
        const now = q.chat.find(m => m.id === asked.id)
        if (!now) return
        if (reason && now.text === asked.text && (now.submissionRevision ?? 0) === (asked.submissionRevision ?? 0)) {
          skipped = { id: now.id, text: now.text, images: now.images, createdAt: now.createdAt, skippedAt: d.now(), reason }
          q.chat = q.chat.filter(m => m.id !== now.id)
          q.skipped = pruneSkipped([skipped, ...(q.skipped ?? []).filter(s => s.id !== now.id)], d.now())
        } else now.checked = true
      })
    } finally {
      checking.delete(projectId)
      notify(projectId)
    }
    if (skipped) {
      if (asked.submissionId) sentRemoved(projectId, asked.submissionId)
      d.onSkipped?.(projectId, skipped)
    }
    await flushChat(projectId)
  }

  // An explicit restoration is once-only, even for simultaneous phone and
  // desktop taps. Check the original submission again inside the transaction.
  async function restoreSkipped(projectId: string, id: string): Promise<MessageQueue> {
    if (!visible(projectId).skipped?.some(x => x.id === id && !x.restoredAt)) return view(projectId)
    let restored = false
    await changeAsync(projectId, q => {
      const s = q.skipped?.find(x => x.id === id && !x.restoredAt)
      if (!s || handingOff.has(handoffKey(projectId, id))) return
      if (s.interrupted && s.submissionId && !sentCanDeliver(projectId, s.submissionId)) {
        throw Error('This submission is no longer waiting in its original conversation. Check the saved chat before sending a new message.')
      }
      q.chat.unshift({
        ...(s.interrupted ? { ...sentAs(s), byYou: s.byYou, submissionRevision: s.submissionRevision } : {}),
        id: d.newId(), text: s.text, images: s.images, createdAt: d.now(), checked: true
      })
      s.restoredAt = d.now()
      restored = true
    })
    if (restored) await flushChat(projectId)
    return view(projectId)
  }

  // The orchestrator is ready for its next message. One wake-up at a time
  // prevents two simultaneous ready events from consuming consecutive turns.
  async function ready(projectId: string): Promise<void> {
    if (waking.has(projectId)) return
    waking.add(projectId)
    try {
      await flushChat(projectId)
      retryPassing(projectId)
      void relayWaiting(projectId).catch(() => {})
      d.onReady?.(projectId)
    } catch {
      // A failed save keeps the original or the recovery entry on disk.
      notify(projectId)
    } finally { waking.delete(projectId) }
  }

  // ---- Threads ----

  // Retry only the metadata write. A receipt that can't be advanced stays
  // durably held for review. Never report a failure to a caller that might
  // respond to it by sending the same request to another helper.
  function record(projectId: string, fn: (q: MessageQueue) => void): void {
    if (d.updateAsync) {
      const commit = () => changeAsync(projectId, fn)
      void commit().catch(commit).catch(() => notify(projectId))
      return
    }
    for (let tries = 0; tries < 2; tries++) {
      try { change(projectId, fn); return } catch { /* the store records failures */ }
    }
    notify(projectId)
  }

  async function reserveBatch(projectId: string, agentId: string, messages: ThreadMessage[], route: ThreadReceipt['route']) {
    const ids = new Set(messages.map(m => m.id))
    const receipt: ThreadReceipt = { id: randomUUID(), route, phase: 'dispatching', startedAt: d.now() }
    const { id } = receipt
    const batch = (q: MessageQueue) => q.threads.filter(m => ids.has(m.id) && m.agentId === agentId && m.state === 'queued')
    const pending = (q: MessageQueue) => batch(q).filter(m => m.receipt?.id === id && m.receipt.phase === 'dispatching')
    const current = () => {
      const rows = pending(stored(projectId))
      return rows.length === ids.size && rows.every(m => !removing.has(handoffKey(projectId, m.id)) && !heldNow(projectId, !!m.byYou) && (m.byYou || !d.run(projectId, agentId)?.paused))
    }
    activeAttempts.add(id)
    try {
      await save(projectId, q => {
        const rows = batch(q)
        if (rows.length !== ids.size || rows.some(m => m.receipt)) throw Error('The messages changed before delivery.')
        for (const m of rows) reserve(m, receipt)
      })
    } catch (error) {
      activeAttempts.delete(id)
      throw error
    }
    const attempt: ThreadAttempt = { id, begin(target) {
      if (d.run(projectId, agentId)?.stoppedAt !== undefined) throw new DeliveryRefused('The helper was stopped. Restore it before retrying.')
      if (!current()) throw new DeliveryRefused('The messages changed while delivery was preparing.')
      // A new helper can reply before the promise announcing its ID resolves.
      if (target !== agentId) d.update(projectId, q => {
        for (const m of pending(q)) m.receipt = { ...receipt, target }
      })
    } }
    async function settle(fn?: (q: MessageQueue, rows: ThreadMessage[]) => void): Promise<boolean> {
      try {
        if (!fn || !pending(stored(projectId)).length) return false
        for (let tries = 0; tries < 2; tries++) {
          try {
            await save(projectId, q => {
              const rows = pending(q)
              if (rows.length) fn(q, rows)
            })
            return true
          } catch { /* Retry only the status write. The durable reservation still holds. */ }
        }
        return false
      } finally {
        activeAttempts.delete(id)
        notify(projectId)
      }
    }
    return { attempt, current, settle }
  }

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
    if (o.id && stored(projectId).threads.some(m => m.id === message.id)) return view(projectId)
    if (owner === 'thread' || owner === 'phone') message.replyToStopAt = d.run(projectId, agentId)?.stoppedAt ?? null
    if (byYou || owner) {
      try { d.restoreForOwner?.(projectId, agentId) } catch { /* the message still goes */ }
    }
    let added = false
    await changeAsync(projectId, (q) => {
      if (q.threads.some(m => m.id === message.id)) return
      added = true
      q.threads.push(message)
      prune(q, d.now())
    })
    if (added) {
      try { await relayWaiting(projectId, agentId) }
      catch {
        // The enqueue already committed. Rejecting now would restore the
        // draft (or trigger the caller's own fallback) alongside that copy.
        const pending = stored(projectId).threads.find(m => m.id === message.id && m.state === 'queued' && !m.receipt)
        if (pending) {
          try {
            await changeAsync(projectId, q => {
              const unsent = q.threads.find(m => m.id === message.id && m.state === 'queued' && !m.receipt)
              if (unsent) Object.assign(unsent, { waitingFor: 'retry', deliveryError: 'The message is saved. Delivery could not start. Check the profile and retry.' })
            })
          } catch { notify(projectId) } // The original, unsent entry is still durable.
        }
      }
    }
    return view(projectId)
  }

  // Remove a thread message: cancels it if it's still queued, otherwise just
  // stops showing it.
  async function removeThreadMessage(projectId: string, id: string): Promise<MessageQueue> {
    offsets.delete(id)
    const key = handoffKey(projectId, id)
    removing.add(key)
    try {
      await changeAsync(projectId, q => {
        const removed = q.threads.find(m => m.id === id)
        q.threads = q.threads.filter(m => m.id !== id)
        if (removed?.direct && removed.state === 'queued' && !removed.receipt) {
          q.threadNotes = addThreadNote(q.threadNotes, { agentId: removed.agentId, title: d.run(projectId, removed.agentId)?.title || 'thread', said: removed.text, outcome: 'The owner cancelled this queued message before delivery.' })
          if (!q.threads.some(m => m.agentId === removed.agentId && m.direct)) q.directThreads = q.directThreads?.filter(agentId => agentId !== removed.agentId)
        }
      })
    } finally { removing.delete(key) }
    return view(projectId)
  }

  // A confirmed missing conversation can take the replacement route. Reserve
  // that launch independently, including an explicit follow-up from the UI.
  async function carryOn(projectId: string, agentId: string, ids: string[], why: string): Promise<boolean> {
    const all = stored(projectId).threads.filter(m => ids.includes(m.id) && m.agentId === agentId && reaches(m) && m.state === 'queued' && !m.receipt)
    if (!d.fresh || !all.length || d.run(projectId, agentId)?.stoppedAt !== undefined) return false
    const again = all.filter(m => m.freshFrom)
    const handed = again.length ? await toOrchestrator(projectId, agentId, again, why) : false
    const mine = all.filter(m => !m.freshFrom)
    if (!mine.length) return handed
    const batch = await reserveBatch(projectId, agentId, mine, 'replacement')
    let next: { agentId: string; started: boolean } | null
    try {
      next = await d.fresh(projectId, agentId, mine, why, batch.attempt)
    } catch (e) {
      if (e instanceof DeliveryRefused) await batch.settle((_, rows) => {
        for (const m of rows) {
          delete m.receipt
          m.deliveryError = `${why} A fresh helper couldn't be started either: ${e.message}`
        }
      })
      else await batch.settle()
      return true
    }
    if (!next) {
      const released = await batch.settle((_, rows) => {
        for (const m of rows) { delete m.receipt; m.deliveryError = why }
      })
      if (released) await toOrchestrator(projectId, agentId, mine, why)
      return true
    }
    const to = next
    await batch.settle((q, rows) => {
      if (to.agentId !== agentId) {
        q.threadNotes = addThreadNote(q.threadNotes, { agentId, title: d.run(projectId, agentId)?.title || 'thread', said: 'The owner wrote to this helper after it had finished.', outcome: to.started ? `It couldn't be reached (${why}), so a fresh helper (${to.agentId}) carried on with its notes and the owner's message.` : `It couldn't be reached (${why}); its message went to the helper already carrying it on (${to.agentId}).` })
      }
      if (to.started) q.directThreads = [...new Set([...(q.directThreads ?? []), to.agentId])]
      for (const m of rows) {
        if (to.agentId !== agentId) { m.freshFrom = agentId; m.agentId = to.agentId }
        delete m.waitingFor
        delete m.deliveryError
        delete m.autoRetries
        if (to.started) {
          m.receipt = { ...m.receipt!, target: to.agentId, phase: 'sent' }
          Object.assign(m, { state: 'sent', sentAt: d.now(), resumed: true, direct: true })
          // Keep the pictures until this new helper acknowledges them.
        } else {
          delete m.receipt
          if (to.agentId === agentId) m.waitingFor = 'finish'
        }
      }
    })
    if (!to.started && to.agentId !== agentId) void relayWaiting(projectId, to.agentId).catch(() => {})
    return true
  }

  // A second replacement would loop. The original owner header is permitted
  // only if all the messages are the owner's own words.
  async function toOrchestrator(projectId: string, agentId: string, messages: ThreadMessage[], why: string): Promise<boolean> {
    const run = d.run(projectId, agentId)
    if (run?.working || run?.stoppedAt !== undefined) return false
    const mine = stored(projectId).threads.filter(m => messages.some(x => x.id === m.id) && m.agentId === agentId && reaches(m) && m.state === 'queued' && !m.receipt)
    if (!mine.length) return false
    const title = run?.title || 'thread'
    const texts = mine.map(m => m.text)
    const owner = mine.every(m => m.owner) ? mine[0].owner : undefined
    const batch = await reserveBatch(projectId, agentId, mine, 'orchestrator')
    try {
      await submit(projectId, unreachablePrompt(title, agentId, texts, why), mine.flatMap(m => m.images ?? []), 'queue', { byYou: true, ...(owner ? { owner } : {}), as: { thread: title, shown: texts.join('\n\n') } })
    } catch {
      await batch.settle()
      return true
    }
    await batch.settle((_, rows) => {
      for (const m of rows) {
        acknowledge(m, agentId, d.now())
        m.toOrchestrator = true
        delete m.autoRetries
      }
    })
    return true
  }

  // A passing problem (a usage limit, signed out, offline, Evani.App pausing) with the owner's message to a
  // helper: tried again by itself when the orchestrator is ready or a helper ends, up to three times; then
  // Retry stays (a plain reason on the message).
  const AUTO_RETRIES = 3
  const canRetryPassing = (m: ThreadMessage, cap: number) => !m.receipt && reaches(m) && m.state === 'queued' && m.waitingFor === 'retry'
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
  const roomHeldNow = (m: ThreadMessage) => !m.receipt && m.state === 'queued' && m.waitingFor === 'retry' && !!m.deliveryError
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
      if (!m.receipt && m.state === 'queued' && (m.waitingFor !== 'retry' || roomHeldNow(m) || canRetryPassing(m, cap))) count++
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

  const eligible = (projectId: string, m: ThreadMessage) => !m.receipt && m.state === 'queued' && m.waitingFor !== 'retry' && !removing.has(handoffKey(projectId, m.id))
    && !heldNow(projectId, !!m.byYou) && (m.byYou || !d.run(projectId, m.agentId)?.paused)

  // A single owner from preparation through the last save, including the
  // legacy relay's asynchronous open and transcript lookup. Re-read each
  // worker's queue after earlier awaits, since another pass may have run.
  async function relayWaiting(projectId: string, onlyAgent?: string): Promise<void> {
    const due = () => stored(projectId).threads.filter(m => (!onlyAgent || m.agentId === onlyAgent) && eligible(projectId, m))
    for (const agentId of new Set(due().map(m => m.agentId))) {
      const key = handoffKey(projectId, agentId)
      if (delivering.has(key)) continue
      const go = due().filter(m => m.agentId === agentId &&
        !(m.direct && (m.waitingFor === 'step' || m.waitingFor === 'finish') && d.run(projectId, agentId)?.working))
      if (!go.length) continue
      delivering.add(key)
      try {
        if (d.direct && await tryDirect(projectId, agentId, go, d.direct)) continue
        await relayThroughChat(projectId, agentId, go)
      } finally {
        delivering.delete(key)
        const ended = finishedDuringDelivery.delete(key)
        if (due().some(m => m.agentId === agentId && (ended || (!m.waitingFor && !go.some(old => old.id === m.id))))) {
          void relayWaiting(projectId, agentId).catch(() => {})
        }
      }
    }
  }

  async function tryDirect(projectId: string, agentId: string, go: ThreadMessage[], direct: NonNullable<QueueDeps['direct']>): Promise<boolean> {
    const title = d.run(projectId, agentId)?.title || 'thread'
    const batch = await reserveBatch(projectId, agentId, go, 'direct')
    let result: DirectResult | null
    try {
      result = await direct(projectId, agentId, go, batch.current, batch.attempt)
    } catch (error) {
      // Only a positively identified pre-launch refusal can authorize an
      // automatic retry or a replacement. An exception after start, including
      // a timeout, leaves the reservation intact with its original pictures.
      if (!(error instanceof DeliveryRefused)) {
        await batch.settle()
        return true
      }
      const raw = error.message
      const wait = d.waitsForPassing?.() && deliveryFailureKind(raw) === 'transient' ? deliveryWait(raw) : null
      const why = wait && !raw.includes(wait) ? `${raw} ${wait}` : raw
      const saved = await batch.settle((q, rows) => {
        for (const m of rows) {
          if (!m.direct) q.threadNotes = addThreadNote(q.threadNotes, { agentId, title, said: m.text, outcome: `Queued: ${why}` })
          delete m.receipt
          Object.assign(m, { direct: true, waitingFor: 'retry', deliveryError: why })
        }
      })
      const owners = go.filter(reaches).map(m => m.id)
      if (saved && error.missing && owners.length) await carryOn(projectId, agentId, owners, why)
      return true
    }
    // A card without a direct route goes through the legacy relay.
    if (!result) return !await batch.settle((_, rows) => {
      for (const m of rows) { delete m.receipt; delete m.waitingFor; delete m.deliveryError }
    })
    const sent = result
    await batch.settle((q, rows) => {
      q.directThreads = [...new Set([...(q.directThreads ?? []), agentId])]
      for (const m of rows) {
        if (!m.direct) q.threadNotes = addThreadNote(q.threadNotes, { agentId, title, said: m.text, outcome: sent.state === 'queued' ? (sent.reason === 'step' ? 'Queued for its next tool step.' : 'Queued until it finishes, then resumed directly.') : 'Sent directly.' })
        m.direct = true
        m.state = sent.state
        m.resumed = sent.resumed
        delete m.deliveryError
        if (sent.state === 'queued') {
          delete m.receipt
          m.waitingFor = sent.reason === 'step' ? 'step' : 'finish'
        } else {
          m.receipt = { ...m.receipt!, phase: 'sent' }
          m.sentAt = d.now()
          delete m.waitingFor
        }
      }
    })
    return true
  }

  async function relayThroughChat(projectId: string, agentId: string, messages: ThreadMessage[]): Promise<void> {
    const ready = () => stored(projectId).threads.filter(m => m.agentId === agentId && messages.some(x => x.id === m.id)
      && eligible(projectId, m) && (m.mode === 'steer' || !d.run(projectId, agentId)?.working))
    if (!ready().length) return
    if (!d.chat(projectId).open) await d.openChat(projectId)
    const size = await d.transcriptSize(projectId, agentId)
    const go = ready()
    if (!go.length) return
    const run = d.run(projectId, agentId)
    const title = run?.title || 'thread'
    const texts = go.map(m => neutraliseOwnerMarks(m.text))
    const images = go.flatMap(m => m.images ?? [])
    let pictures: string[] = []
    if (images.length && d.savePictures) {
      try { pictures = d.savePictures(images, { projectId, agentId }) }
      catch { /* The orchestrator can still see the images. */ }
    }
    const batch = await reserveBatch(projectId, agentId, go, 'relay')
    if (!batch.current()) {
      await batch.settle((_, rows) => {
        for (const m of rows) { delete m.receipt; delete m.waitingFor; delete m.deliveryError }
      })
      return
    }
    try {
      d.send(projectId, relayPrompt(title, agentId, texts, !run?.working, pictures), images, { thread: title, shown: texts.join('\n\n'), ...(go.every(m => m.byYou) ? { byYou: true } : {}) })
    } catch {
      await batch.settle()
      return
    }
    if (await batch.settle((_, rows) => {
      for (const m of rows) {
        m.receipt = { ...m.receipt!, phase: 'sent' }
        m.state = 'sent'
        m.sentAt = d.now()
        if (!run?.working) m.resumed = true
        delete m.direct
        delete m.waitingFor
        delete m.deliveryError
        forgetPictures(m)
      }
    })) {
      for (const m of go) offsets.set(m.id, size)
      watchDelivery()
    }
  }

  // Harness-only delivery to the addressed Claude helper, at its next tool step.
  function takeThreadInput(projectId: string, agentId: string): string | null {
    if (d.saving?.(projectId) || d.run(projectId, agentId)?.stoppedAt !== undefined) return null
    const mine = stored(projectId).threads.filter(m => m.agentId === agentId && m.direct && m.mode === 'steer' && m.waitingFor === 'step' && eligible(projectId, m))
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
    const ids = new Set(mine.map(m => m.id))
    const receipt: ThreadReceipt = { id: randomUUID(), route: 'step', phase: 'acknowledged', startedAt: d.now() }
    // A hook takes input synchronously. Its durable transition must finish
    // before returning the text to the worker.
    change(projectId, q => {
      for (const m of q.threads) if (ids.has(m.id)) {
        m.receipt = receipt
        acknowledge(m, agentId, d.now())
      }
    })
    return text
  }

  function acknowledgeThread(projectId: string, agentId: string, attempt?: string): void {
    const due = (m: ThreadMessage) => matches(m, agentId, attempt) && (!m.receipt || awaitingReceipt(m))
    if (!stored(projectId).threads.some(due)) return
    record(projectId, q => {
      for (const m of q.threads) if (due(m)) acknowledge(m, agentId, d.now())
      q.directThreads = [...new Set([...(q.directThreads ?? []), agentId])]
    })
  }

  function helperFinished(projectId: string, agentId: string, outcome: string, attempt?: string): boolean {
    const key = handoffKey(projectId, agentId)
    if (delivering.has(key)) finishedDuringDelivery.add(key)
    const q = stored(projectId)
    const belongs = (m: ThreadMessage) => matches(m, agentId, attempt) || (m.agentId === agentId && m.receipt?.route === 'step' && m.receipt.phase === 'acknowledged')
    const mine = q.threads.filter(belongs)
    const waiting = q.threads.some(m => m.agentId === agentId && m.direct && !m.receipt && m.state === 'queued')
    if (!mine.length && !waiting && !q.directThreads?.includes(agentId)) return false
    // A delayed finish from a previous launch cannot finish or requeue a
    // newer launch. A hook without the launch ID can't confirm receipt.
    if (!mine.length && q.threads.some(m => m.agentId === agentId && awaitingReceipt(m))) return true
    if (mine.length && mine.every(m => m.receipt?.phase === 'completed') && !waiting) return true
    record(projectId, saved => {
      saved.directThreads = saved.directThreads?.filter(id => id !== agentId)
      saved.threadNotes = addThreadNote(saved.threadNotes, { agentId, title: d.run(projectId, agentId)?.title || 'thread', said: 'The direct exchange continued.', outcome: outcome || 'The helper ended without a reply.' })
      for (const m of saved.threads) if (belongs(m)) {
        if (m.receipt?.phase === 'acknowledged') complete(m, d.now())
        else if (!m.receipt || awaitingReceipt(m)) {
          // A stopped process, a timeout and an early exit all lack proof
          // of consumption. Keep the payload and never infer "not sent".
          if (m.agentId !== agentId) { m.freshFrom = m.agentId; m.agentId = agentId }
          if (m.receipt) m.receipt = { ...m.receipt, phase: 'sent' }
          Object.assign(m, { direct: true, state: 'queued', waitingFor: 'retry', deliveryError: UNCERTAIN_DELIVERY })
        }
      }
    })
    retryPassing(projectId)
    if (waiting) void relayWaiting(projectId, agentId).catch(() => {})
    return true
  }

  function takeThreadNotes(projectId: string): string | null {
    if (d.saving?.(projectId)) return null
    const text = threadNotesText(stored(projectId).threadNotes)
    if (text) change(projectId, (q) => { delete q.threadNotes })
    return text
  }

  // `followUp`: the owner's "Start a follow-up job" on his message that couldn't pick its helper back up (ThreadComposer.tsx):
  // a fresh helper of the same type starts with its notes, its open plan steps and his message (carryOn), or, when none
  // can, the orchestrator gets it. Only his own words (or a recalled answer) have it; anything else is a plain Retry.
  async function retryThreadMessage(projectId: string, id: string, followUp = false): Promise<MessageQueue> {
    const key = handoffKey(projectId, id)
    if (retrying.has(key)) return view(projectId)
    retrying.add(key)
    try { return await retryOne(projectId, id, followUp) }
    finally { retrying.delete(key) }
  }

  async function retryOne(projectId: string, id: string, followUp: boolean): Promise<MessageQueue> {
    const m = stored(projectId).threads.find(m => m.id === id && m.state === 'queued' && m.waitingFor === 'retry')
    if (!m || delivering.has(handoffKey(projectId, m.agentId))) return view(projectId)
    const stop = d.run(projectId, m.agentId)?.stoppedAt ?? null
    if (followUp && m.receipt) throw Error(UNCERTAIN_DELIVERY)
    if (followUp && reaches(m)) {
      const key = handoffKey(projectId, m.agentId)
      delivering.add(key)
      try {
        if (await carryOn(projectId, m.agentId, [m.id], m.deliveryError || 'the owner asked for a follow-up job')) return view(projectId)
      } finally { delivering.delete(key) }
    }
    await changeAsync(projectId, q => {
      const retry = q.threads.find(x => x.id === id && x.agentId === m.agentId && x.state === 'queued' && x.waitingFor === 'retry')
      if (retry && retry.receipt?.id === m.receipt?.id) {
        if (retry.owner === 'thread' || retry.owner === 'phone') retry.replyToStopAt = stop
        delete retry.receipt
        delete retry.waitingFor
        delete retry.deliveryError
        delete retry.sentAt
      }
    })
    await relayWaiting(projectId, m.agentId)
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
      for (const m of q.threads) if (found.has(m.id) && !m.direct) {
        Object.assign(m, { state: 'delivered', deliveredAt: d.now() })
        if (m.receipt) m.receipt = { ...m.receipt, phase: 'acknowledged' }
      }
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
      const relayed = stored(projectId).threads.some((m) => !m.direct && m.state === 'sent' && to.includes(m.agentId))
      if (relayed) {
        change(projectId, (q) => {
          for (const m of q.threads) if (!m.direct && m.state === 'sent' && to.includes(m.agentId)) Object.assign(m, { state: 'relayed', relayedAt: d.now() })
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
        void d.openChat(projectId).then(() => flushChat(projectId)).catch(() => notify(projectId))
      } else void flushChat(projectId).catch(() => notify(projectId))
      void relayWaiting(projectId).catch(() => {})
    }
  }

  function getQueues(): Record<string, MessageQueue> {
    return Object.fromEntries(Object.keys(d.queues()).map((id) => [id, view(id)]))
  }

  // An interrupted direct resume must be visible and retryable after restart.
  // Do not blindly replay it: the helper may have consumed it before the crash.
  for (const [projectId, q] of Object.entries(d.queues())) {
    if (q.threads.some((m) => m.direct && m.state === 'sent')) record(projectId, (stored) => {
      for (const m of stored.threads) if (m.direct && m.state === 'sent') Object.assign(m, { state: 'queued', waitingFor: 'retry', deliveryError: UNCERTAIN_DELIVERY })
    })
  }
  // Pick up anything that was on its way before a restart.
  watchDelivery()

  return {
    send,
    submit,
    edit,
    setTitle,
    askTitle,
    replaceSubmission,
    remove,
    removeQueued,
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
    delivering: (projectId: string, agentId: string): boolean => delivering.has(handoffKey(projectId, agentId)),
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
