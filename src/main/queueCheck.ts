// Is a queued message still needed? The app side of queueCheckCore.ts: what
// happened since it was queued (commits with their files, threads that finished
// with their reports, Next steps marked done, your later messages), the small
// model (Haiku, no tools, one short call, logged on the Costs tab like other
// helper calls) and the chat note for a message held back (QueueSkippedNote.tsx).
// queueControl.ts plugs it into the queue.
//
// Test copies (headless) have no Claude: suggestive cases are just sent there.
// VIBEDECK_QUEUECHECK_STUB (headless only) stands in for the model: a JSON
// object from words in the message to its reply, "fail" or "timeout". With
// VIBEDECK_QUEUECHECK_TEST=1 a fake orchestrator stands in for the real one
// (queueTest below; scripts/queuecheck-ui-check.mjs).

import { app } from 'electron'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentRun, ChatItem, ImageAttachment, QueuedMessage, SkippedMessage } from '../shared/types'
import { checkQueued, type CheckEvidence, type CheckOutcome } from './queueCheckCore'
import { rewriteArgs } from './askUserCore'
import { getActivity } from './activity'
import * as chat from './chat'
import { repo } from './git'
import { findProject, getMessageQueues, getNextSteps } from './store'
import { recordHelperUsage } from './projectCosts'
import { headless } from './health'

export const skippedItemId = (skipId: string) => `queue-skipped-${skipId}`

// "3:12 pm", or "Oct 9, 3:12 pm" when it wasn't today.
function clock(at: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase()
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`
}

// ---- What happened since ----

async function commitsSince(folder: string, since: number): Promise<CheckEvidence['commits']> {
  try {
    const { git, prefix } = await repo(folder)
    const raw = await git.raw([
      'log',
      `--since=${new Date(since - 1000).toISOString()}`,
      '--max-count=20',
      '--name-only',
      '--format=%x1e%h%x1f%ct%x1f%s',
      ...(prefix ? ['--', prefix] : [])
    ])
    return raw
      .split('\x1e')
      .filter((x) => x.trim())
      .map((chunk) => {
        const [head, ...files] = chunk.split('\n')
        const [hash, ct, subject] = head.split('\x1f')
        return { hash, at: Number(ct) * 1000, subject: subject ?? '', files: files.map((f) => f.trim()).filter(Boolean) }
      })
      .filter((c) => c.at >= since && c.subject)
  } catch {
    return [] // not a git repository
  }
}

// Finished on its own report: not stopped, failed, lost or handed over.
const finished = (r: AgentRun, since: number) =>
  !!r.endedAt && r.endedAt >= since && !r.paused && !r.handedOver && !(r as { endedHow?: unknown }).endedHow && !!r.summary?.trim()

async function evidence(projectId: string, item: QueuedMessage, later: QueuedMessage[]): Promise<CheckEvidence> {
  const project = findProject(projectId)
  const since = item.createdAt
  return {
    commits: await commitsSince(project.path, since),
    threads: getActivity(projectId)
      .runs.filter((r) => finished(r, since))
      .slice(0, 15)
      .map((r) => ({ title: r.task, summary: r.summary ?? '', endedAt: r.endedAt! })),
    steps: getNextSteps(projectId)
      .steps.filter((s) => s.status === 'done' && (s.doneAt ?? 0) >= since)
      .map((s) => ({ title: s.title, detail: s.detail, doneAt: s.doneAt! })),
    later: [
      ...chat
        .userMessages(projectId)
        .filter((m) => m.time > since && m.text.trim())
        .map((m) => ({ text: m.text, at: m.time, queued: false })),
      ...later.filter((m) => m.text.trim()).map((m) => ({ text: m.text, at: m.createdAt, queued: true }))
    ]
  }
}

// ---- The model ----

// Thinking off: the answer is one short JSON object. A file, as in nextsteps.ts.
function settingsFile(): string {
  const file = path.join(app.getPath('userData'), 'queue-check-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

const stubPrompts: string[] = []
function stubModel(): ((system: string, prompt: string) => Promise<string>) | null {
  const raw = headless ? process.env.VIBEDECK_QUEUECHECK_STUB : undefined
  if (!raw) return null
  let replies: Record<string, string> = {}
  try {
    replies = JSON.parse(raw)
  } catch {
    return null
  }
  return async (_system, prompt) => {
    stubPrompts.push(prompt)
    const message = (/<message>\n([\s\S]*?)\n<\/message>/.exec(prompt)?.[1] ?? '').toLowerCase()
    const key = Object.keys(replies).find((k) => message.includes(k.toLowerCase()))
    const reply = key ? replies[key] : 'fail'
    if (reply === 'fail') throw new Error('The stand-in model failed on purpose.')
    if (reply === 'timeout') return new Promise<string>(() => {}) // never answers: the time limit decides
    await new Promise((resolve) => setTimeout(resolve, 300))
    return reply
  }
}

function realModel(projectId: string, timeoutMs: number): ((system: string, prompt: string) => Promise<string>) | null {
  if (headless) return null
  return async (system, prompt) => {
    const { runModel } = await import('./runModel')
    const raw = await runModel({ kind: 'Queued message check', args: rewriteArgs(settingsFile(), system), cwd: findProject(projectId).path, timeoutMs, input: prompt })
    const result = JSON.parse(raw)
    recordHelperUsage(projectId, 'queued message check', result) // the Costs tab counts it
    if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
    return String(result.result ?? '')
  }
}

// ---- The check, for the queue ----

export const QUEUE_CHECK_TIMEOUT_MS = 15_000
export const lastOutcomes: { projectId: string; text: string; outcome: CheckOutcome }[] = [] // the latest few (tests)

export async function checkQueuedMessage(projectId: string, item: QueuedMessage, later: QueuedMessage[]): Promise<string | null> {
  const outcome = await checkQueued(item, {
    evidence: () => evidence(projectId, item, later),
    model: stubModel() ?? realModel(projectId, QUEUE_CHECK_TIMEOUT_MS),
    clock,
    timeoutMs: QUEUE_CHECK_TIMEOUT_MS,
    log: (message) => console.warn(message)
  }).catch((): CheckOutcome => ({ action: 'send', why: 'model-failed' }))
  lastOutcomes.unshift({ projectId, text: item.text, outcome })
  lastOutcomes.length = Math.min(lastOutcomes.length, 20)
  return outcome.action === 'skip' ? outcome.reason : null
}

// ---- The note in the chat ----

export function postSkipped(projectId: string, s: SkippedMessage): void {
  chat.postItem(projectId, { kind: 'queue-skipped', id: skippedItemId(s.id), projectId, skipId: s.id })
}

// After a restart (or when the chat is opened), the notes of messages still held come back.
chat.onChatOpened((projectId) => {
  for (const s of (getMessageQueues()[projectId]?.skipped ?? []).slice().reverse()) {
    if (!s.restoredAt) postSkipped(projectId, s)
  }
})

// ---- Test copies only: a fake orchestrator (VIBEDECK_QUEUECHECK_TEST=1, headless) ----

interface QueueTest {
  status(projectId: string): { open: boolean; connected: boolean; busy: boolean; starting: boolean }
  send(projectId: string, text: string, images: ImageAttachment[]): void
  setBusy(projectId: string, busy: boolean): void
  addRun(projectId: string, run: AgentRun): void
  endTurn(projectId: string): void
  openIdle(projectId: string): Promise<boolean> // a chat open with no session (as askFirstControl.ts opens one), e.g. EVANI AI's for her disk card
  post(projectId: string, item: unknown): void // any chat item as it is (scripts/remote-cards-check.mjs: one of each card kind, even one this build doesn't know)
  raise(input: unknown): Promise<unknown> // a "needs you" card as Evani.App itself raises one (attention.ts)
  block(projectId: string, agentId: string, file: string): Promise<unknown> // a write the folder lock stopped, and its folder card (attention.ts), as a real one
  sent: { projectId: string; text: string; at: number; images: { mediaType: string; bytes: number; sha1: string }[] }[] // the pictures as their type, size and hash
  prompts: string[]
  outcomes: typeof lastOutcomes
  ready?: (projectId: string) => void // set by queueControl.ts
}

function testHook(): QueueTest {
  const busy = new Map<string, boolean>()
  const t: QueueTest = {
    status: (projectId) => ({ open: chat.chatStatus(projectId).open, connected: true, busy: !!busy.get(projectId), starting: false }),
    send: (projectId, text, images) => {
      t.sent.push({ projectId, text, at: Date.now(), images: images.map((i) => ({ mediaType: i.mediaType, bytes: Buffer.from(i.data, 'base64').length, sha1: createHash('sha1').update(i.data).digest('hex') })) })
      chat.postItem(projectId, { kind: 'user', id: `you-test-${t.sent.length}`, text, images: images.length, time: Date.now() })
      busy.set(projectId, true)
    },
    setBusy: (projectId, on) => void busy.set(projectId, on),
    addRun: (projectId, run) => void getActivity(projectId).runs.unshift(run),
    endTurn: (projectId) => {
      busy.set(projectId, false)
      t.ready?.(projectId)
    },
    openIdle: async (projectId) => {
      if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId), undefined, { idle: true })
      return chat.chatStatus(projectId).open
    },
    post: (projectId, item) => chat.postItem(projectId, item as ChatItem),
    raise: async (input) => (await import('./askUserControl')).raiseAttention(input as Parameters<typeof import('./askUserControl').raiseAttention>[0]),
    block: async (projectId, agentId, file) => {
      const a = getActivity(projectId)
      a.waiting = [{ id: `test-block-${Date.now()}`, kind: 'blocked', agentId, time: Date.now(), text: `Blocked a write outside the project folder: ${file}`, path: file }, ...a.waiting.filter((w) => w.path !== file)]
      return (await import('./askUserControl')).raiseAttention((await import('./attentionCore')).blockedItem({ projectId, agentId, path: file }))
    },
    sent: [],
    prompts: stubPrompts,
    outcomes: lastOutcomes
  }
  return t
}

export const queueTest: QueueTest | null = headless && process.env.VIBEDECK_QUEUECHECK_TEST === '1' ? testHook() : null
if (queueTest) (globalThis as any).__vibedeckQueueCheckTest = queueTest
