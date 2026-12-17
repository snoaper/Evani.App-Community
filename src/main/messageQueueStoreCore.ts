// One authoritative queue per project. Never replay a backup, an abandoned
// migration or a temporary copy. It may contain work that was already sent.
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { ImageAttachment, MessageQueue } from '../shared/types'
import { keepUnreadableCopy, writeFileAtomicSync } from './atomicWriteCore'
import { validReceipt } from './threadReceiptCore'
import { QUIT_SAVE_MS, saveThread, type BatchWrite, type SavePart, type SaveThread, type WaitResult } from './saveThreadCore'
import { checkedDirectory, generationName, projectKey, projectRecord, queueGeneration, queueMarker, queueRoot, readProjectRecord, type ImageIndex } from './queueFilesCore'

type Queues = Record<string, MessageQueue>
type RecordValue = Record<string, unknown>
interface QueueStoreDeps {
  write?: (file: string, text: string) => void
  writer?: Pick<SaveThread, 'writeBatch'>
  preserve?: (file: string) => string | null
  log?: (kind: string, data: Record<string, unknown>) => void
}

const record = (v: unknown): v is RecordValue => !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const pictures = (v: unknown): boolean => Array.isArray(v) && v.every(p => record(p) && id(p.mediaType) && typeof p.data === 'string')
const flags = ['byYou', 'auto', 'check', 'checked', 'direct', 'recall', 'continueWorkerModelJob', 'continueQQTask']
const message = (v: unknown): v is RecordValue => record(v) && id(v.id) && typeof v.text === 'string' && Number.isFinite(v.createdAt)
  && (v.owner === undefined || v.owner === 'chat' || v.owner === 'thread' || v.owner === 'phone' || v.owner === 'card')
  && (v.submissionId === undefined || id(v.submissionId))
  && flags.every(key => v[key] === undefined || typeof v[key] === 'boolean')

function validQueue(q: unknown): q is MessageQueue {
  if (!record(q) || !Array.isArray(q.chat) || !Array.isArray(q.threads)) return false
  if (!q.chat.every(m => message(m) && pictures(m.images))) return false
  if (!q.threads.every(m => message(m) && id(m.agentId) && (m.mode === 'steer' || m.mode === 'queue')
    && (m.state === 'queued' || m.state === 'sent' || m.state === 'relayed' || m.state === 'delivered')
    && (m.replyToStopAt == null || Number.isFinite(m.replyToStopAt))
    && (m.receipt === undefined || (validReceipt(m.receipt)
      && (m.receipt.phase === 'dispatching' ? m.state === 'queued' && m.waitingFor === 'retry'
        : m.receipt.phase === 'sent' ? (m.state === 'sent' || m.state === 'relayed' || (m.state === 'queued' && m.waitingFor === 'retry'))
        : m.state === 'delivered')))
    && (m.images === undefined || pictures(m.images)))) return false
  if (new Set(q.threads.map(m => m.id)).size !== q.threads.length || new Set(q.chat.map(m => m.id)).size !== q.chat.length) return false
  if (q.skipped !== undefined && !(Array.isArray(q.skipped) && q.skipped.every(m => message(m)
    && (m.interrupted === undefined || m.interrupted === true)
    && typeof m.reason === 'string' && Number.isFinite(m.skippedAt) && pictures(m.images)))) return false
  if (q.directThreads !== undefined && !(Array.isArray(q.directThreads) && q.directThreads.every(id))) return false
  const notes = q.threadNotes
  return notes === undefined || (record(notes) && Array.isArray(notes.entries) && notes.entries.every(n =>
    record(n) && id(n.agentId) && typeof n.title === 'string' && typeof n.said === 'string' &&
    (n.outcome === undefined || typeof n.outcome === 'string')))
}

// Only the queue view owns these five fields. Avoid a JSON replacer that
// also strips project IDs or nested fields that happen to have these names.
function persistent(q: MessageQueue): MessageQueue {
  const { held, heldFor, yoursGo, checking, heldStarts, ...stored } = q
  return stored
}

// Mutations are isolated until the atomic rename succeeds. Keep large
// immutable image strings shared instead of cloning their contents.
function draftOf(q: MessageQueue | undefined): MessageQueue {
  if (!q) return { chat: [], threads: [] }
  const images = (list: ImageAttachment[]) => list.map(p => ({ ...p }))
  return {
    ...q,
    chat: q.chat.map(m => ({ ...m, images: images(m.images) })),
    threads: q.threads.map(m => ({ ...m, ...(m.receipt ? { receipt: { ...m.receipt } } : {}), ...(m.images ? { images: images(m.images) } : {}) })),
    ...(q.skipped ? { skipped: q.skipped.map(m => ({ ...m, images: images(m.images) })) } : {}),
    ...(q.directThreads ? { directThreads: [...q.directThreads] } : {}),
    ...(q.threadNotes ? { threadNotes: { ...q.threadNotes, entries: q.threadNotes.entries.map(n => ({ ...n })) } } : {})
  }
}

function populated(q: MessageQueue): boolean {
  return !!(q.chat.length || q.threads.length || q.skipped?.length || q.threadNotes?.entries.length || q.directThreads?.length)
}

interface Pending {
  wait(ms: number): WaitResult
  done: Promise<void>
  finish(ok: boolean): void
}

interface QueueWrite {
  parts: SavePart[]
  retire: string[]
  publish(): void
  draft: MessageQueue
}

// Keep new-image preparation cooperative. Ordinary edits have no new
// images, and post their small snapshot to the writer in the same turn.
const SLICE_MS = 4

export function createMessageQueueStore(file: () => string, deps: QueueStoreDeps = {}) {
  const write = deps.write ?? writeFileAtomicSync
  const preserve = deps.preserve ?? keepUnreadableCopy
  let queues: Queues | undefined
  let blocked = false
  let generation: string | undefined
  let legacyBytes: number | undefined
  const damaged = new Set<string>()
  const indexes = new Map<string, ImageIndex>()
  const pending = new Map<string, Pending>()
  let migrating: Pending | undefined

  const note = (kind: string, count = 0) => {
    try { deps.log?.(kind, { affectedProjects: count }) } catch { /* No message content in diagnostics. */ }
  }

  function loadGeneration(name: string): Queues {
    const all: Queues = Object.create(null)
    const dir = path.join(queueRoot(file()), name)
    checkedDirectory(dir)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!/^[a-f0-9]{32}\.json$/.test(entry.name)) continue
      const key = entry.name.slice(0, -5)
      const location = path.join(dir, entry.name)
      try {
        if (!entry.isFile()) throw Error('Invalid project record.')
        const record = readProjectRecord(dir, key, JSON.parse(fs.readFileSync(location, 'utf8')))
        if (!validQueue(record.queue)) throw Error('Invalid message queue.')
        const q = persistent(record.queue)
        if (populated(q)) all[record.projectId] = q
        if (record.images.size) indexes.set(record.projectId, record.images)
      } catch {
        // Keep the entire project intact. Do not silently drop a missing
        // image, load an older entry, or prevent edits to healthy siblings.
        damaged.add(key)
      }
    }
    if (damaged.size) note('queue-project-unavailable', damaged.size)
    generation = name
    return all
  }

  function load(): Queues {
    if (queues) return queues
    const all: Queues = Object.create(null)
    const marker = file()
    const root = queueRoot(marker)
    let text: string
    try {
      checkedDirectory(root, true)
      const stat = fs.lstatSync(marker, { throwIfNoEntry: false })
      if (!stat && !fs.existsSync(root)) return (queues = all)
      if (!stat?.isFile()) throw Error('Missing or inaccessible queue marker.')
      legacyBytes = stat.size
      text = fs.readFileSync(marker, 'utf8')
    } catch {
      blocked = true
      note('queue-unreadable')
      return (queues = all)
    }
    let raw: unknown
    try { raw = JSON.parse(text) } catch { /* preserve below */ }
    if (record(raw) && (typeof raw.version === 'number' || typeof raw.schema === 'number')) {
      const current = queueGeneration(raw)
      if (current) {
        try { return (queues = loadGeneration(current)) } catch { note('queue-unreadable') }
      } else note('queue-unknown-version')
      blocked = true
      return (queues = all)
    }
    if (!record(raw) && fs.existsSync(root)) {
      blocked = true
      note('queue-marker-damaged')
      return (queues = all)
    }
    let invalid = 0
    if (record(raw)) {
      for (const [projectId, value] of Object.entries(raw)) {
        if (id(projectId) && validQueue(value)) all[projectId] = persistent(value)
        else invalid++
      }
    }
    if (!record(raw) || invalid) {
      if (text.length && !preserve(marker)) {
        blocked = true
        note('queue-preserve-failed', invalid)
        return (queues = Object.create(null))
      }
      note('queue-damaged', invalid)
    }
    if (text === '{}') legacyBytes = 0
    return (queues = all)
  }

  function* prepare(projectId: string, change: (q: MessageQueue) => void, background: boolean): Generator<void, QueueWrite> {
    const all = load()
    if (!id(projectId)) throw Error('A project ID is required.')
    if (blocked || damaged.has(projectKey(projectId))) throw Error('The saved message queue is unavailable. Check the profile and restart Evani before queuing more work.')
    const entry = draftOf(all[projectId])
    change(entry)
    const draft = persistent(entry)
    if (!validQueue(draft)) throw Error('The message queue change is invalid.')
    const marker = file()
    const next = generation ?? generationName()
    const dir = path.join(queueRoot(marker), next)
    const parts: SavePart[] = []
    const refs = new Map<string, ImageIndex>()
    if (!generation) {
      // If the very first write is interrupted there is still an explicit
      // empty legacy store. A later *missing* marker is an error, never a
      // reason to dispatch an abandoned generation.
      if (legacyBytes === undefined) parts.push({ file: marker, text: '{}' })
      if (legacyBytes) parts.push({ file: path.join(dir, 'legacy.json'), copyFrom: marker, bytes: legacyBytes })
      for (const [other, q] of Object.entries(all)) if (other !== projectId) {
        const sibling = yield* projectRecord(dir, other, q, background)
        parts.push(...sibling.parts)
        refs.set(other, sibling.images)
        if (background) yield
      }
    }
    const updated = yield* projectRecord(dir, projectId, draft, background, indexes.get(projectId))
    parts.push(...updated.parts)
    refs.set(projectId, updated.images)
    if (!generation) parts.push({ file: marker, json: queueMarker(next) })
    function publish() {
      generation = next
      legacyBytes = undefined
      for (const [key, index] of refs) {
        if (index.size) indexes.set(key, index)
        else indexes.delete(key)
      }
      // Other projects can finish while this one is on the writer thread.
      const current: Queues = Object.assign(Object.create(null), queues)
      if (populated(draft)) current[projectId] = draft
      else delete current[projectId]
      queues = current
    }
    return { parts, retire: updated.retire, publish, draft }
  }

  const active = (projectId: string) => migrating ?? pending.get(projectId)
  const saving = (projectId: string) => active(projectId)?.done

  async function updateAsync(projectId: string, change: (q: MessageQueue) => void): Promise<MessageQueue> {
    // At most one outstanding copy per project. A later edit is always
    // based on the previous *committed* snapshot. Unrelated projects don't
    // have to wait to prepare their saves once migration has committed.
    while (active(projectId)) await active(projectId)!.done
    const steps = prepare(projectId, change, true)
    let tx: QueueWrite
    let job: BatchWrite | undefined
    // Both the async loop and the bounded quit flush can advance this
    // iterator. Only the first to reach its end ever submits a batch.
    function advance(until: number) {
      if (job) return job
      do {
        const step = steps.next()
        if (step.done) {
          tx = step.value
          return job = (deps.writer ?? saveThread()).writeBatch(tx.parts, tx.retire)
        }
      } while (performance.now() < until)
      return undefined
    }
    function wait(ms: number): WaitResult {
      const end = performance.now() + ms
      const submitted = job ?? (ms > 0 ? advance(end) : undefined)
      return submitted?.wait(Math.max(0, end - performance.now())) ?? 'timeout'
    }
    function finish(ok: boolean) {
      if (pending.get(projectId) !== task) return
      pending.delete(projectId)
      if (migrating === task) migrating = undefined
      if (ok) tx.publish()
      else note('queue-save-failed', 1)
    }
    async function persist() {
      // Return to the sender after the first piece. A quit in that gap can
      // still drain the same iterator and submit its batch synchronously.
      let submitted = advance(performance.now())
      while (!submitted) {
        await yieldTurn()
        submitted = advance(performance.now() + SLICE_MS)
      }
      if (!(await submitted.done).ok) throw Error('Could not save your message queue. Check available disk space and profile access.')
    }
    const done = persist().then(() => finish(true), error => { finish(false); throw error })
    const task = { wait, done, finish }
    pending.set(projectId, task)
    if (!generation) migrating = task
    await done
    return tx!.draft
  }

  function settle(task: Pending, ms: number): WaitResult {
    const result = task.wait(ms)
    if (result !== 'timeout') task.finish(result === 'written')
    return result
  }

  // Compatibility for callbacks that have to return input synchronously
  // (notably a running worker's tool hook). Never overtake an earlier save.
  function update(projectId: string, change: (q: MessageQueue) => void): MessageQueue {
    const prior = active(projectId)
    if (prior && settle(prior, 50) !== 'written') throw Error('The previous queue save is still pending or failed. Try again.')
    const step = prepare(projectId, change, false).next()
    if (!step.done) throw Error('Unexpected asynchronous queue preparation.')
    const tx = step.value
    try {
      for (const part of tx.parts) {
        if ('chunks' in part) throw Error('Unexpected asynchronous attachment.')
        write(part.file, 'text' in part ? part.text : 'copyFrom' in part ? fs.readFileSync(part.copyFrom, 'utf8') : JSON.stringify(part.json))
      }
    } catch (error) {
      note('queue-save-failed', 1)
      throw error
    }
    tx.publish()
    for (const old of tx.retire) {
      try { fs.unlinkSync(old) } catch { /* unused data cannot be dispatched */ }
    }
    return tx.draft
  }

  function flush(limitMs = QUIT_SAVE_MS): WaitResult {
    const end = Date.now() + limitMs
    let result: WaitResult = 'written'
    for (const task of pending.values()) {
      const status = settle(task, Math.max(0, end - Date.now()))
      if (status === 'timeout') return 'timeout'
      if (status === 'failed') result = 'failed'
    }
    return result
  }

  // Offline downgrade only. A partial export would silently abandon a
  // project. Never offer an archived migration input as a current queue.
  function exportLegacy(): Queues {
    const all = load()
    if (blocked || damaged.size || pending.size) throw Error('A complete queue export is unavailable. Check the profile and close Evani first.')
    return Object.fromEntries(Object.entries(all).map(([project, q]) => {
      const copy = draftOf(q)
      for (const m of copy.threads) {
        if (m.receipt && (m.receipt.phase === 'dispatching' || (m.receipt.phase === 'sent' && m.direct))) {
          m.state = 'queued'
          m.waitingFor = 'retry'
          m.deliveryError = 'Delivery is unconfirmed. Check the conversation before retrying.'
        }
        delete m.receipt
      }
      return [project, copy]
    }))
  }

  return { load, update, updateAsync, saving, flush, exportLegacy }
}
