// Phone approvals, the PC's logic (docs/remote.md "Phone approvals"). Phone approvals are always on (the owner,
// 2026-11-02, Bible TOOL-21): there is no switch and no per-task or per-project setting. An agent's
// request_phone_approval call lands here: refused only when no phone is paired; then the file is checked (type by extension
// and by its first bytes, at most 10 MB), kept in memory only, and the paired phones are told that a request
// waits (its caption, question, name, type and size: never a path). A phone fetches the bytes itself, in
// pieces, over the existing sealed calls (approvals.chunk), and answers with approvals.decide. The call
// waits for that answer like ask_user's wait=true; past the wait, or when Evani.App pauses, it returns and
// the answer reaches the agent as a message. After 24 hours it expires; the agent can cancel it. Once a
// request ends (answered, expired, cancelled) its bytes are dropped and the phones' list no longer has it,
// so the phone deletes its copy.
//
// Plain logic with everything it touches passed in: tests/phoneApproval.test.mjs runs it in Node.

import {
  CAPTION_MAX,
  PHONE_APPROVAL_CHUNK_BYTES,
  PHONE_APPROVAL_EXPIRY_MS,
  PHONE_APPROVAL_MAX_BYTES,
  PHONE_APPROVAL_MAX_OPEN,
  QUESTION_MAX,
  APPROVAL_TYPES,
  WORDS,
  checkApprovalFile,
  decisionLine,
  extOf,
  type PhoneApprovalChunk,
  type PhoneApprovalDecision,
  type PhoneApprovalView
} from '../shared/phoneApproval'

export type ApprovalOutcome =
  | { kind: 'decided'; decision: PhoneApprovalDecision }
  | { kind: 'expired' }
  | { kind: 'cancelled'; by: 'agent' | 'app' }

export interface ApprovalResult {
  text: string
  isError?: boolean
  id?: string
  owner?: boolean // the owner's own decision (the wiring marks it as theirs)
  outcome?: ApprovalOutcome['kind'] | 'waiting'
}

export interface PhoneApprovalDeps {
  now(): number
  newId(): string
  // Evani Remote is on with at least one paired phone.
  phonePaired(): boolean
  // The file at this path (already made absolute): its size, then its bytes (null: not a readable file).
  fileSize(path: string): number | null
  readFile(path: string): Uint8Array | null
  // The list changed: tell the paired phones (the remote event approval:update).
  broadcast(list: PhoneApprovalView[]): void
  // A request went out: the thread's line in the project chat (what was sent, and to where).
  sent?(view: PhoneApprovalView, agentId: string): void
  // A request ended: the thread's line, and (when no call waits for it any more) the agent's message.
  ended(view: PhoneApprovalView, agentId: string, line: string, outcome: ApprovalOutcome, late: boolean): void
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(t: unknown): void
}

interface Pending {
  view: PhoneApprovalView
  agentId: string
  bytes: Uint8Array
  waiters: Set<(o: ApprovalOutcome | 'release') => void>
  late: boolean // no call waits for it any more: its answer goes as a message
  timer: unknown
}

export interface RequestInput {
  projectId: string
  agentId: string
  thread: string
  path: string // absolute
  caption: unknown
  question?: unknown
}

const words = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max) : '')

export const waitingText = (id: string, why: 'timeout' | 'stopped' | 'paused'): string =>
  `Still waiting for the owner’s answer on their phone (approval ${id}). ${why === 'paused' ? 'Evani.App paused, so this call stopped waiting. ' : why === 'stopped' ? 'This call stopped waiting. ' : ''}` +
  'Their answer will reach you as a message; carry on with other parts meanwhile, or call it off with cancel_phone_approval.'

export function outcomeLine(o: ApprovalOutcome): string {
  if (o.kind === 'decided') return decisionLine(o.decision)
  return o.kind === 'expired' ? WORDS.expired : WORDS.cancelled
}

export function createPhoneApprovals(d: PhoneApprovalDeps) {
  const pending = new Map<string, Pending>()
  const setTimer = d.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = d.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>))

  const list = (): PhoneApprovalView[] => {
    const t = d.now()
    for (const p of [...pending.values()]) if (p.view.expiresAt <= t) finish(p.view.id, { kind: 'expired' }, false)
    return [...pending.values()].map((p) => ({ ...p.view })).sort((a, b) => a.createdAt - b.createdAt)
  }

  const tell = () => {
    try {
      d.broadcast(list())
    } catch {
      // Phones that missed it ask again (approvals.list) when they reconnect.
    }
  }

  // A request ends: its bytes go, its waiters get the outcome, the phones' list drops it.
  function finish(id: string, outcome: ApprovalOutcome, announce = true): boolean {
    const p = pending.get(id)
    if (!p) return false
    pending.delete(id)
    clearTimer(p.timer)
    p.bytes = new Uint8Array(0)
    const waited = p.waiters.size > 0 && !p.late
    for (const w of [...p.waiters]) w(outcome)
    p.waiters.clear()
    try {
      d.ended(p.view, p.agentId, outcomeLine(outcome), outcome, !waited)
    } catch {
      // The line in the chat is a courtesy; the call's answer (or message) is what counts.
    }
    if (announce) tell()
    return true
  }

  function refuse(text: string): ApprovalResult {
    return { text, isError: true }
  }

  // The agent's call. Resolves with the owner's decision, or (past waitMs, on abort, or when Evani.App
  // pauses) with "still waiting": the request stays, and its answer goes as a message.
  async function request(input: RequestInput, o: { waitMs: number; signal?: AbortSignal }): Promise<ApprovalResult> {
    // Always on: the only gate is a paired phone (Evani Remote on).
    if (!d.phonePaired()) return refuse(WORDS.noPhone)
    const caption = words(input.caption, CAPTION_MAX)
    if (!caption) return refuse(WORDS.noCaption)
    const question = words(input.question, QUESTION_MAX)
    const name = String(input.path).split(/[\\/]/).pop() ?? ''
    if (!APPROVAL_TYPES[extOf(name)]) return refuse(WORDS.badType)
    const size = d.fileSize(input.path)
    if (size === null) return refuse(WORDS.missing)
    if (size > PHONE_APPROVAL_MAX_BYTES) return refuse(WORDS.tooBig(size))
    const bytes = d.readFile(input.path)
    const checked = checkApprovalFile(name, bytes)
    if (!checked.ok) return refuse(checked.why)
    list() // (expired ones go first)
    if (pending.size >= PHONE_APPROVAL_MAX_OPEN) return refuse(WORDS.tooMany)
    const t = d.now()
    const id = d.newId()
    const view: PhoneApprovalView = {
      id,
      projectId: input.projectId,
      thread: words(input.thread, 200),
      caption,
      ...(question ? { question } : {}),
      name: name.slice(0, 200),
      mime: checked.mime,
      kind: checked.kind,
      size: bytes!.length,
      createdAt: t,
      expiresAt: t + PHONE_APPROVAL_EXPIRY_MS
    }
    const p: Pending = { view, agentId: input.agentId, bytes: bytes!, waiters: new Set(), late: false, timer: null }
    p.timer = setTimer(() => finish(id, { kind: 'expired' }), PHONE_APPROVAL_EXPIRY_MS)
    pending.set(id, p)
    try {
      d.sent?.({ ...view }, input.agentId)
    } catch {
      // A courtesy line.
    }
    tell()
    return wait(p, o)
  }

  function wait(p: Pending, o: { waitMs: number; signal?: AbortSignal }): Promise<ApprovalResult> {
    const id = p.view.id
    return new Promise<ApprovalResult>((resolve) => {
      let timer: unknown = null
      const done = (r: ApprovalResult) => {
        clearTimer(timer)
        o.signal?.removeEventListener('abort', onAbort)
        p.waiters.delete(onOutcome)
        resolve(r)
      }
      const stopWaiting = (why: 'timeout' | 'stopped' | 'paused') => {
        p.late = true
        done({ text: waitingText(id, why), id, outcome: 'waiting' })
      }
      const onOutcome = (out: ApprovalOutcome | 'release') => {
        if (out === 'release') return stopWaiting('paused')
        done({ text: outcomeLine(out), id, owner: out.kind === 'decided', outcome: out.kind })
      }
      const onAbort = () => stopWaiting('stopped')
      p.waiters.add(onOutcome)
      if (o.signal?.aborted) return onAbort()
      o.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimer(() => stopWaiting('timeout'), Math.max(1, o.waitMs))
    })
  }

  // ---- The phone's calls ----

  // A piece of the file (any offset inside it), for a phone that can see the project.
  function chunk(projectId: string, id: string, offset: number): PhoneApprovalChunk {
    const p = pending.get(id)
    if (!p || p.view.projectId !== projectId) throw new Error(WORDS.gone)
    const size = p.bytes.length
    if (!Number.isInteger(offset) || offset < 0 || offset >= size) throw new Error('Not allowed: bad offset.')
    const end = Math.min(size, offset + PHONE_APPROVAL_CHUNK_BYTES)
    return { offset, size, data: Buffer.from(p.bytes.subarray(offset, end)).toString('base64'), done: end >= size }
  }

  // Approve or Reject from a phone (the PC checked its scope and the decision's shape).
  function decide(projectId: string, id: string, decision: PhoneApprovalDecision): PhoneApprovalView[] {
    const p = pending.get(id)
    if (!p || p.view.projectId !== projectId) throw new Error(WORDS.gone)
    finish(id, { kind: 'decided', decision })
    return list()
  }

  // ---- The agent's cancel, and Evani.App's own ----

  // An agent calls off its own request (the orchestrator: any of its project's).
  function cancel(projectId: string, agentId: string, id: string): ApprovalResult {
    const p = pending.get(id)
    if (!p || p.view.projectId !== projectId || (agentId !== 'orchestrator' && p.agentId !== agentId)) return { text: WORDS.gone, isError: true }
    finish(id, { kind: 'cancelled', by: 'agent' })
    return { text: WORDS.cancelled, id, outcome: 'cancelled' }
  }

  // Every request of these projects (all when unset) ends: e.g. a project removed.
  function cancelAll(projectIds?: string[]): number {
    let n = 0
    for (const p of [...pending.values()]) if (!projectIds || projectIds.includes(p.view.projectId)) n += finish(p.view.id, { kind: 'cancelled', by: 'app' }, false) ? 1 : 0
    if (n) tell()
    return n
  }

  // Restart & update or a usage pause: waiting calls return now; the requests stay on the phone.
  function releaseWaits(projectIds?: string[]): number {
    let n = 0
    for (const p of pending.values()) {
      if (projectIds && !projectIds.includes(p.view.projectId)) continue
      for (const w of [...p.waiters]) {
        w('release')
        n++
      }
    }
    return n
  }

  return { request, list, chunk, decide, cancel, cancelAll, releaseWaits, size: () => pending.size }
}

export type PhoneApprovals = ReturnType<typeof createPhoneApprovals>
