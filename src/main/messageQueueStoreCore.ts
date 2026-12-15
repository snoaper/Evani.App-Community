// The existing project-id -> queue file. Never replay a last-good or abandoned
// temporary copy automatically. It may contain work that was already sent.
import fs from 'node:fs'
import type { ImageAttachment, MessageQueue } from '../shared/types'
import { keepUnreadableCopy, writeFileAtomicSync } from './atomicWriteCore'
import { validReceipt } from './threadReceiptCore'

type Queues = Record<string, MessageQueue>
type RecordValue = Record<string, unknown>
interface QueueStoreDeps {
  write?: (file: string, text: string) => void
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
    && (m.receipt === undefined || validReceipt(m.receipt))
    && (m.images === undefined || pictures(m.images)))) return false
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

export function createMessageQueueStore(file: () => string, deps: QueueStoreDeps = {}) {
  const write = deps.write ?? writeFileAtomicSync
  const preserve = deps.preserve ?? keepUnreadableCopy
  let queues: Queues | undefined
  let blocked = false

  const note = (kind: string, count = 0) => {
    try { deps.log?.(kind, { affectedProjects: count }) } catch { /* No message content in diagnostics. */ }
  }

  function load(): Queues {
    if (queues) return queues
    const all: Queues = Object.create(null)
    let text: string
    try {
      text = fs.readFileSync(file(), 'utf8')
    } catch (error) {
      // An inaccessible file may be intact. Never replace it with an empty store.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        blocked = true
        note('queue-unreadable')
      }
      return (queues = all)
    }
    let raw: unknown
    try { raw = JSON.parse(text) } catch { /* preserve below */ }
    if (record(raw) && (typeof raw.version === 'number' || typeof raw.schema === 'number')) {
      // A newer envelope has different semantics. Leave it for its own version.
      blocked = true
      note('queue-unknown-version')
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
      // Keep the entire original before using any healthy siblings. Never
      // guess which entries in a damaged project are safe to dispatch.
      if (text.length && !preserve(file())) {
        blocked = true
        note('queue-preserve-failed', invalid)
        return (queues = Object.create(null))
      }
      note('queue-damaged', invalid)
    }
    return (queues = all)
  }

  function update(projectId: string, change: (q: MessageQueue) => void): MessageQueue {
    const all = load()
    if (blocked) throw Error('The saved message queue is unavailable. Check the profile and restart Evani before queuing more work.')
    if (!id(projectId)) throw Error('A project ID is required.')
    const draft = draftOf(all[projectId])
    change(draft)
    const entry = persistent(draft)
    const next = Object.assign(Object.create(null), all) as Queues
    if (entry.chat.length || entry.threads.length || entry.skipped?.length || entry.threadNotes?.entries.length || entry.directThreads?.length) {
      next[projectId] = entry
    } else delete next[projectId]
    try {
      write(file(), JSON.stringify(next))
    } catch (error) {
      note('queue-save-failed', 1)
      throw error
    }
    queues = next
    return entry
  }

  return { load, update }
}
