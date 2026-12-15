// Long-lived app-server runtime. No Electron, accounts or process globals: the
// owner supplies a child, cards and persistence; tests use a scripted server.
import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { CODEX_FRAME_LIMIT, CODEX_TEXT_LIMIT, withinPictureBudget } from './codexFrames'
import { toolResultText, type keepResultImages } from './chatImages'
import type { ChatItem } from '../shared/types'
import type { CodexModel, CodexUsage } from '../shared/providers'
import { allowedModelEffort } from '../shared/modelToggles'
import { codexCapacity, codexCapacityFailure, mergeCodexUsage } from '../shared/codexUsage'
import { ChatInbox, type ChatRuntime, type ChatTurnOutcome } from './chatRuntime'
import { CODEX_STARTUP_TIMEOUT_MS, MODEL_LIST_MAX_PAGES, parseCodexAccount, parseCodexModelPages, parseCodexRateLimits } from './codexAppServerCore'
import { chatHookTrustEdits } from './codexOrchestratorCore'
import { DELEGATION_REQUIRED } from './orchestratorExecutionCore'

// Update only together with the protocol contract tests. A different CLI must
// never silently acquire new execution/approval semantics in a running chat.
export const CODEX_CHAT_CLI_VERSION = '0.177.3'
const SAVED_TURN_CLI_VERSIONS: readonly string[] = [CODEX_CHAT_CLI_VERSION, '0.177.1', '0.173.0', '0.172.0']
export const CODEX_CHAT_CLI_VERSIONS: readonly string[] = [...SAVED_TURN_CLI_VERSIONS, '0.163.0']
export const CODEX_CHAT_PROTOCOL_REASON = "OpenAI chat is held because this Codex version sent a message Evani.App can't handle yet"
export const CODEX_AUTH_REASON = 'This ChatGPT account needs to reconnect. Your Evani sign-in is separate. Reconnect this account, then continue the same conversation.'
export class CodexAuthError extends Error { readonly signedOut=true;constructor(){super(CODEX_AUTH_REASON)} }
export function codexAuthFailure(value:unknown):boolean {
  if(!value||typeof value!=='object')return false
  const e=value as Record<string,any>,info=e.codexErrorInfo??e.data?.codexErrorInfo
  if(info==='unauthorized'||e.code===401||e.status===401||e.statusCode===401||e.data?.httpStatusCode===401)return true
  if(info&&typeof info==='object'&&['httpConnectionFailed','responseStreamConnectionFailed','responseStreamDisconnected','responseTooManyFailedAttempts'].some(k=>info[k]?.httpStatusCode===401))return true
  if(['unauthorized','authentication_error','invalid_authentication','invalid_api_key','token_expired','refresh_token_reused','refresh_token_expired'].includes(e.code))return true
  return typeof e.message==='string'&&/(?:\b(?:oauth|access|refresh) token\b[^\n]{0,80}\b(?:expired|revoked|invalid|reused)\b|\b401\b[^\n]{0,40}\bunauthorized\b|\bauthentication (?:failed|required)\b|\bnot authenticated\b)/i.test(e.message)
}
class CodexRequestError extends Error {
  constructor(method: string) {
    super(`Codex rejected ${method}. ${method === 'model/list' ? 'Model discovery failed; this does not mean your saved model was removed.' : method === 'thread/resume' ? 'The saved conversation could not be resumed; it has not been deleted.' : 'The startup step could not complete.'} See the diagnostic log for the protocol error code, then retry.`)
  }
}
class MissingCodexRollout extends CodexRequestError {}

// Older versions saved the ID of an idle chat even though Codex doesn't
// persist it until the first turn. Require local history spanning its start,
// with only notices since the switch or connector restart. A gap isn't proof.
export function unusedCodexSession(items: readonly ChatItem[], startedAt?: number): boolean {
  if (!startedAt || !Number.isSafeInteger(startedAt) || startedAt <= 0) return false
  let anchored = false
  for (const item of items) {
    if (item.time && item.time <= startedAt && startedAt - item.time <= 300_000 && item.kind === 'notice'
      && (item.text.startsWith('Now on ') || item.id.startsWith('codex-connector-'))) anchored = true
    if (anchored && (item.kind !== 'notice' || !item.time)) return false
    if (item.time && item.time >= startedAt && item.kind !== 'notice') return false
  }
  return anchored
}

class CodexBootInterrupted extends Error {
  readonly method: string
  constructor(method: string) {
    super(`Codex did not complete ${method}.`)
    this.method = method
  }
}

const REPEAT_LOG_MS = 10 * 60_000 // a protocol note already written this recently is counted, not written again
const UNCERTAIN_DELIVERY = 'Evani could not confirm whether Codex took your message. Check the saved conversation before sending it again.'

export interface CodexChatInput {
  id: string
  input: ({ type: 'text'; text: string; text_elements?: unknown[] } | { type: 'image'; url: string } | { type: 'localImage'; path: string })[]
}

// The same ordered, already checked chat blocks go into a first message, a follow-up
// or an edited message. A caption is optional and its position matters for quoted pictures.
export function codexInput(blocks: readonly any[]): CodexChatInput['input'] {
  const input: CodexChatInput['input'] = []
  for (const b of blocks) {
    if (b?.type === 'text') input.push({ type: 'text', text: b.text })
    if (b?.type === 'image' && b.source?.type === 'base64') {
      input.push({ type: 'image', url: `data:${b.source.media_type};base64,${b.source.data}` })
    }
  }
  return input
}

export type CodexChatEvent =
  | { kind: 'ready'; threadId: string; model: string; models: CodexModel[]; createdAt: number }
  | { kind: 'item'; item: ChatItem; history?: boolean }
  | { kind: 'busy'; busy: boolean }
  | { kind: 'seen'; id: string }
  | { kind: 'done'; outcome: ChatTurnOutcome; inputIds?: string[]; compacting?: true }
  | { kind: 'usage'; usage: CodexUsage }
  | { kind: 'tokens'; usage: unknown }
  | { kind: 'recovering'; reason: string }
  // cause (Stage 6 T9: a helper on this runtime reads it): 'protocol' an unknown message from this Codex version (MODELS-105),
  // 'usage' its account refused more work. The chat shows only the reason.
  | { kind: 'held'; reason: string; signedOut?:true; cause?: 'protocol' | 'usage' }

export interface CodexChatRuntimeDeps {
  start: () => ChildProcess
  stop: (child: ChildProcess) => void
  // The old process must be gone before another one can open the same thread.
  retireForRecovery?: (child: ChildProcess) => Promise<boolean>
  cwd: string
  model: string
  cliVersion?: string
  effort?: string
  instructions: string
  // A new conversation gets current project rules, without the previous engine's switch summary.
  freshInstructions?: () => string
  threadId?: string
  // After a restart (helperHost.ts): `start` attaches to this thread's app-server, still running on the helper host and
  // already initialized and trusted; its events so far are replayed. No thread or turn is started: it follows the running one.
  attach?: { threadId: string }
  hasHistory?: boolean // Evani already retained the visible chat locally.
  unusedSession?: boolean // Evidence from the orchestrator's retained history only.
  beforeFirstTurn?: (threadId: string, createdAt: number) => void
  config?: Record<string, unknown>
  hookCommand?: string
  mcpPermissionHook?: boolean
  filmSession?: boolean
  protectedProfile?: boolean
  // Stage 6 T9: a helper on this runtime runs as `codex exec` did, approval_policy "never" inside its sandbox (its checks are
  // Evani.App's hook); the chat asks (on-request, the default).
  approvalPolicy?: 'on-request' | 'never'
  checkEvent?: (method: string, params: any) => boolean
  observe?: (method: string, params: any) => void
  // A finished `imageGeneration` item (a picture Codex made): what the chat shows for it (the saved picture, or a
  // plain notice why there is none), or null. Unset: such items stay quiet, as before.
  image?: (item: unknown) => ChatItem | null
  // Only a chat has a thumbnail store. Helpers and Motion don't keep tool screenshots here.
  toolImages?: typeof keepResultImages
  validateTurn?: () => { model: string; effort?: string } | void // current account/pause/model policy and selection, just before a new turn
  // Metadata only: never pass params, identifiers, prompts or server errors.
  log: (line: string) => void
  // A single-step answer only. Never persist acceptForSession or policy changes.
  approve: (tool: string, input: Record<string, unknown>, id: string, signal: AbortSignal) => Promise<boolean>
  ask: (questions: unknown[], signal: AbortSignal) => Promise<Record<string, { answers: string[] }>>
  timeoutMs?: number
  now?: () => number
  // Stage 6 T11b: a scripted stand-in model on this PC (the post-update conformance smoke, conformanceSmoke.ts, in the hidden
  // test copy only): there is no ChatGPT sign-in to read, no usage and no model list, so the model is taken as given. Every
  // other step (the hooks' trust, the thread, its turns and checks) is as for a real helper.
  standIn?: boolean
}

export const quiet = new Set([
  'thread/started', 'thread/status/changed', 'thread/name/updated', 'thread/archived', 'thread/unarchived',
  'thread/compacted', 'turn/diff/updated', 'serverRequest/resolved',
  'thread/sample/textDelta', 'thread/search/partial', 'thread/section/changed',
  'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta',
  'item/plan/delta', 'item/mcpToolCall/progress', 'item/fileChange/outputDelta',
  'item/commandExecution/terminalInteraction', 'hook/started', 'hook/completed',
  'mcpServer/oauthLogin/completed', 'skills/changed',
  'thread/readState/changed', 'thread/deleted', 'thread/closed', 'thread/reverted',
  'thread/attachment/updated', 'thread/goal/updated', 'thread/prediction/updated', 'thread/goal/cleared',
  'thread/queue/changed', 'project/changed', 'thread/project/updated', 'thread/environment/connected',
  'thread/environment/disconnected', 'thread/settings/updated',
  'item/autoApprovalReview/started', 'item/autoApprovalReview/completed', 'autoApprovalReview/strictReviewRequired',
  'command/exec/outputDelta', 'process/outputDelta', 'process/exited', 'item/fileChange/patchUpdated',
  'mcpServer/event/stream/notification', 'account/updated', 'account/gatewayOAuth/changed',
  'app/list/updated', 'remoteControl/status/changed', 'externalAgentConfig/import/progress',
  'externalAgentConfig/import/completed', 'fs/changed', 'model/rerouted', 'model/verification',
  'modelProvider/authRecoveryStarted', 'modelProvider/authRecoveryCompleted', 'turn/moderationMetadata',
  'model/safetyBuffering/updated', 'warning', 'guardianWarning', 'deprecationNotice', 'configWarning',
  'fuzzyFileSearch/sessionUpdated', 'fuzzyFileSearch/sessionCompleted',
  'thread/realtime/started', 'thread/realtime/itemAdded', 'thread/realtime/item/started',
  'thread/realtime/item/transcript/delta', 'thread/realtime/item/completed', 'thread/realtime/transcript/delta',
  'thread/realtime/transcript/done', 'thread/realtime/outputAudio/delta', 'thread/realtime/sdp',
  'thread/realtime/error', 'thread/realtime/closed', 'windows/worldWritableWarning',
  'windowsSandbox/setupCompleted', 'account/login/completed'
])
export const inertItems = new Set(['reasoning', 'plan', 'webSearch', 'imageView', 'imageGeneration', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction'])
export const reportedItems = new Set(['hookPrompt', 'functionCallOutput', 'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity', 'sleep'])
export const supportedRequests = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request'])
export const refusedRequests = new Set(['item/tool/call', 'account/chatgptAuthTokens/refresh', 'attestation/generate', 'applyPatchApproval', 'execCommandApproval', 'currentTime/read'])
// Schema IDs are opaque strings, not file names. They are only compared or used
// as Map/UI keys; punctuation does not grant filesystem or execution access.
const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512
const protocolName = (value: unknown): string => typeof value === 'string' && value.length <= 160 && /^[A-Za-z][A-Za-z0-9]*(?:\/[A-Za-z][A-Za-z0-9]*){0,5}$/.test(value) ? value : 'unavailable'
type ProtocolContext = { method?: unknown; id?: unknown }
const connectorName = (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(name)
const connectorTransportLost = (error: unknown): boolean => typeof error === 'string' && /\b(?:transport (?:closed|disconnected)|connection (?:closed|reset|refused)|broken pipe|ECONNRESET|ECONNREFUSED|EPIPE)\b/i.test(error)

export class CodexChatRuntime implements ChatRuntime<CodexChatInput, CodexChatEvent> {
  private deps: CodexChatRuntimeDeps
  private events = new ChatInbox<CodexChatEvent>()
  private child?: ChildProcess
  private offeredModels: CodexModel[] = []
  private usage?: CodexUsage
  private usageRevision = 0
  private pending = new Map<number, { resolve: (result: any) => void; reject: (error?: Error) => void; timer: ReturnType<typeof setTimeout>; method: string; clientId?: string }>()
  private reconciledReplies = new Map<number, string>()
  private requests = new Map<string | number, AbortController>()
  private next = 0
  private closed = false
  private started = false
  private bootRetried = false
  private reconnected = false
  private restoringTurn = false
  private connectorRepairs = new Map<string, 'pending' | 'attempted' | 'held'>()
  private initialized = false
  private paused = false
  private authRecovering = false
  private pumping = false
  private compacting = false
  private compactStart?: ReturnType<typeof setTimeout>
  private switchingThread = false
  private queued: CodexChatInput[] = []
  private thread?: string
  private freshThreadCreatedAt?: number
  private turn?: string
  private completedTurns = new Set<string>()
  private lastTurn?: string
  private messageTurns = new Map<string, string>()
  private sendingId?: string
  private deliveryWaiters: (() => void)[] = []
  private model: string
  private effort?: string
  private items = new Map<string, any>()
  private text = new Map<string, string>()

  constructor(deps: CodexChatRuntimeDeps) {
    this.deps = deps
    this.model = deps.model
    this.effort = deps.effort
  }

  start(): AsyncIterable<CodexChatEvent> {
    if (this.started || this.closed) return this.events
    this.started = true
    // Attached: the replayed events are this thread's from the start.
    if (this.deps.attach) this.thread = this.deps.attach.threadId
    try {
      this.connect()
      void this.bootWithRetry().catch((e) => this.hold(e instanceof CodexRequestError ? e.message : 'OpenAI chat could not start or resume. Check the diagnostic log and try again.'))
    } catch { this.hold('Codex could not be started. Check the OpenAI account in Settings.') }
    return this.events
  }

  private connect(): void {
    const child = this.child = this.deps.start()
    const active = () => !this.closed && this.child === child
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!active()) return
      // Scan each chunk once. Searching the whole growing line at every read made a
      // multi-picture turn quadratic, even before the old 8 MB cutoff.
      const text = decoder.write(chunk)
      let start = 0
      while (active() && start < text.length) {
        const end = text.indexOf('\n', start)
        const part = text.slice(start, end < 0 ? text.length : end)
        const size = buffer.length + part.length
        if (size > CODEX_FRAME_LIMIT) return this.protocolHold('frame-too-large')
        const frame = buffer + part
        if (end < 0) {
          // Don't accumulate an unbounded line of ordinary text while waiting for LF.
          if (buffer.length <= CODEX_TEXT_LIMIT && size > CODEX_TEXT_LIMIT &&
              !/data:image\/|"mcpToolCall"|"imageGeneration"/.test(frame)) return this.protocolHold('frame-too-large')
          buffer = frame
          return
        }
        buffer = ''
        start = end + 1
        const line = frame.trim()
        if (!line) continue
        let message: any
        try { message = JSON.parse(line) } catch { this.protocolHold('invalid-json'); continue }
        if (size > CODEX_TEXT_LIMIT && !withinPictureBudget(size, message, this.pending.get(message?.id)?.method ??
            (this.reconciledReplies.has(message?.id) ? 'turn/start' : undefined))) return this.protocolHold('frame-too-large')
        try { this.receive(message) } catch { this.protocolHold('message-handler-failed', message, message?.params?.item) }
      }
    })
    child.stdin?.on('error', () => { if (active()) this.connectionLost('OpenAI chat lost its connection to Codex. Try again.') })
    child.stderr?.on('data', () => {}) // drain; never keep account or token details
    child.once('error', (e: NodeJS.ErrnoException) => { if (active()) this.hold(`Codex could not be started (${['ENOENT', 'EACCES', 'EPERM', 'EINVAL'].includes(e.code || '') ? e.code : 'process error'}). Check the CLI executable and project folder, then try again.`) })
    child.once('exit', (code) => { if (active()) this.connectionLost(`Codex stopped${Number.isInteger(code) ? ` (exit ${code})` : ''}. Your messages are still in the chat; try again.`) })
  }

  private mayRetryBoot(method: string): boolean {
    return !!this.deps.retireForRecovery && !this.deps.attach && !this.bootRetried
      && !this.initialized && (method === 'initialize' || method === 'thread/resume')
  }

  private connectionLost(reason: string): void {
    for (const [id, request] of this.pending) {
      if (!this.mayRetryBoot(request.method)) continue
      this.pending.delete(id)
      clearTimeout(request.timer)
      request.reject(new CodexBootInterrupted(request.method))
      return
    }
    if ([...this.pending.values()].some(({ method }) => method === 'turn/start' || method === 'turn/steer')) return this.hold(UNCERTAIN_DELIVERY)
    if (this.deps.retireForRecovery && !this.deps.attach && this.initialized && !this.paused && this.thread
      && this.turn && !this.pumping && !this.reconnected && this.supportsSavedTurns()) {
      this.reconnected = true
      void this.reconnectTurn(this.thread, this.turn).catch(() => this.hold('Evani could not recover the saved Codex turn. Check the conversation before continuing.'))
      return
    }
    this.hold(this.turn ? 'Codex stopped after accepting your message. Its saved work is kept in this conversation. Check it before continuing.' : reason)
  }

  private supportsSavedTurns(): boolean {
    return SAVED_TURN_CLI_VERSIONS.includes(this.deps.cliVersion ?? '')
  }

  private write(message: unknown): void {
    if (!this.closed) this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private request(method: string, params: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error('closed'))
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.diagnostic('request-timeout', { method, id })
        if (this.mayRetryBoot(method)) return reject(new CodexBootInterrupted(method))
        reject(new Error('timeout'))
        this.hold(method === 'turn/start' || method === 'turn/steer' ? UNCERTAIN_DELIVERY : `Codex did not answer ${method} in time. Your chat is held; try again.`)
      }, this.deps.timeoutMs ?? (this.initialized || method.startsWith('turn/') ? 45_000 : CODEX_STARTUP_TIMEOUT_MS))
      const clientId = method === 'turn/start' ? (params as { clientUserMessageId?: string }).clientUserMessageId : undefined
      this.pending.set(id, { resolve, reject: (error) => reject(error ?? new CodexRequestError(method)), timer, method, clientId })
      this.write({ id, method, params })
    })
  }

  // The account's sign-in, usage and models (false: it was held, with the reason shown).
  private async readAccountAndModels(): Promise<boolean> {
    const account = parseCodexAccount(await this.request('account/read', { refreshToken: false }))
    if (account.kind !== 'chatgpt') { this.hold(CODEX_AUTH_REASON,true); return false }
    await this.readUsage()
    const pages: any[] = []
    let cursor: string | null = null
    let complete = false
    const modelCursors = new Set<string>()
    for (let page = 0; page < MODEL_LIST_MAX_PAGES; page++) {
      const result = await this.request('model/list', cursor ? { cursor } : {})
      if (!Array.isArray(result?.data)) break
      pages.push(result)
      const next = result.nextCursor
      if (next == null || next === '') { complete = true; break }
      if (typeof next !== 'string' || modelCursors.has(next)) break
      modelCursors.add(next)
      cursor = next
    }
    if (!complete) { this.hold('OpenAI model discovery returned an incomplete list. Refresh this account’s models and retry; your saved model has not been declared unavailable.'); return false }
    const models = parseCodexModelPages(pages)
    this.offeredModels = models
    if (!models.some((m) => m.id === this.model)) {
      const client = this.deps.cliVersion ? `Codex ${this.deps.cliVersion}` : 'Codex'
      this.hold(`${client} did not list ${this.model} for this ChatGPT account. Refresh Models for this account, then retry.`)
      return false
    }
    return true
  }

  private async bootWithRetry(recovered?: { thread: string; turn?: string }): Promise<void> {
    try { await this.boot(recovered) } catch (error) {
      if (!(error instanceof CodexBootInterrupted) || !this.mayRetryBoot(error.method) || this.closed) throw error
      this.bootRetried = true
      const resume = error.method === 'thread/resume'
      if (await this.replaceTransport(resume ? 'Codex did not reopen the saved chat in time. Evani is retrying it.' : 'Codex did not finish starting. Evani is reconnecting this chat.', error.method)) await this.boot(recovered)
    }
  }

  private cancelTurnRequests(): void {
    for (const request of this.requests.values()) request.abort()
    this.requests.clear()
  }

  private clearTransportRequests(): void {
    this.cancelTurnRequests()
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject() }
    this.pending.clear()
    this.reconciledReplies.clear()
  }

  private async replaceTransport(reason: string, method: string): Promise<boolean> {
    const old = this.child
    if (!old || !this.deps.retireForRecovery || this.closed) return false
    this.child = undefined
    this.initialized = false
    this.authRecovering = false
    this.clearTransportRequests()
    // A replacement process establishes fresh connections for all the configured tools.
    for (const [name, state] of this.connectorRepairs) if (state === 'pending') this.connectorRepairs.set(name, 'attempted')
    this.emit({ kind: 'recovering', reason })
    this.diagnostic('transport-recovery', { method, id: 0 })
    try { old.stdin?.end() } catch { /* The process may already have exited. */ }
    if (!(await this.deps.retireForRecovery(old))) {
      if (!this.closed) this.child = old
      this.hold('Evani could not stop the stalled Codex process. Your messages are still in the chat.')
      return false
    }
    if (this.closed) return false
    this.connect()
    return true
  }

  private async reviewHooks(command: string) {
    const result = await this.request('hooks/list', { cwds: [this.deps.cwd] })
    // A definition mismatch is deterministic. Keep it out of the transport retry loop.
    try {
      const edits = chatHookTrustEdits(result, command, this.deps.mcpPermissionHook)
      return { edits, trusted: result.data[0].hooks.every((hook: any) => hook.trustStatus === 'trusted') }
    } catch {
      this.diagnostic('hook-definition-mismatch', { method: 'hooks/list', id: 0 })
      this.hold('OpenAI chat is held because the safety hooks reported by Codex do not match this project’s configuration. No work was started.')
      return
    }
  }

  private async verifyHooks(command: string): Promise<boolean> {
    const before = await this.reviewHooks(command)
    if (!before) return false
    // Concurrent chats can write the same account's session-flag keys between the
    // write and the readback. Retry once with the original, verified definitions.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.request('config/batchWrite', { edits: before.edits, reloadUserConfig: true })
      const after = await this.reviewHooks(command)
      if (!after) return false
      if (after.trusted) return true
    }
    this.diagnostic('hooks-untrusted', { method: 'hooks/list', id: 0 })
    this.hold('OpenAI chat is held because its safety hooks are not trusted. No work was started.')
    return false
  }

  private threadParams(instructions = this.deps.instructions) {
    return { cwd: this.deps.cwd, model: this.model, approvalPolicy: this.deps.approvalPolicy ?? 'on-request',
      ...(this.deps.protectedProfile ? {} : { sandbox: this.deps.filmSession ? 'read-only' : 'workspace-write' }),
      developerInstructions: instructions, config: this.deps.config ?? {} }
  }

  private async boot(recovered?: { thread: string; turn?: string }): Promise<void> {
    const initialize = { clientInfo: { name: 'evani_app', title: 'Evani.App', version: '1' }, capabilities: { experimentalApi: false } }
    await this.request('initialize', initialize)
    this.write({ method: 'initialized' })
    if (this.deps.attach) {
      // Its hooks were trusted when it started; its thread and turn are running.
      if (!this.deps.standIn && !(await this.readAccountAndModels())) return
      if (this.closed) return
      this.initialized = true
      this.emit({ kind: 'ready', threadId: this.thread!, model: this.model, models: this.offeredModels, createdAt: this.now() })
      void this.pump()
      return
    }
    if (this.deps.hookCommand && !await this.verifyHooks(this.deps.hookCommand)) return
    if (!this.deps.standIn && !(await this.readAccountAndModels())) return
    const params = this.threadParams()
    // Full resume responses include every image/tool result and can exceed the
    // frame budget. Resume the SAME thread with metadata; hydrate separately.
    let savedThread = recovered?.thread ?? this.deps.threadId
    let result
    try {
      result = savedThread
        ? await this.request('thread/resume', { ...params, threadId: savedThread, excludeTurns: true })
        : await this.request('thread/start', params)
    } catch (error) {
      // Only a missing, never-used pre-upgrade chat. Never fork a disconnected
      // turn, a helper, or a chat whose saved work cannot be accounted for.
      if (!(error instanceof MissingCodexRollout) || !savedThread || recovered || this.closed
        || !this.deps.unusedSession || !this.deps.hasHistory || this.thread) throw error
      this.diagnostic('unused-thread-recovery', { method: 'thread/resume', id: 0 })
      this.deps = { ...this.deps, threadId: undefined, unusedSession: false }
      savedThread = undefined
      result = await this.request('thread/start', params)
    }
    const method = savedThread ? 'thread/resume' : 'thread/start'
    if (!validId(result?.thread?.id) || (savedThread && result.thread.id !== savedThread)) return this.protocolHold('invalid-thread-id', { method, id: 0 })
    if (this.deps.filmSession && result.model && result.model !== this.model) return this.hold('OpenAI selected a different model. Choose another Motion model and retry.')
    this.thread = result.thread.id
    this.deps.observe?.('instructions', { sources: result.instructionSources })
    if (recovered?.turn && !(await this.recoverSavedTurn(recovered.turn, result.thread.status?.type === 'idle'))) return
    // History comes from the same app-server/account, never by opening auth files.
    if (savedThread && !recovered && !this.deps.hasHistory) {
      const items: any[] = []
      let cursor: string | null = null
      const cursors = new Set<string>()
      // Only a bounded recent window is needed by the composer. The full
      // conversation remains in Codex and Evani's Transcript view.
      // Recent servers offer turn summaries, which omit large tool payloads.
      // Keep native items as a fallback for older rollouts and servers.
      const recent = this.supportsSavedTurns() ? await this.recentSummary() : undefined
      if (recent) {
        items.push(...recent.items)
        cursor = recent.earlier ? 'earlier' : null
      }
      for (let page = 0; !recent && page < 5; page++) {
        const history = await this.request('thread/items/list', { threadId: this.thread, limit: 20, sortDirection: 'desc', ...(cursor ? { cursor } : {}) })
        if (!Array.isArray(history?.data)) return this.protocolHold('invalid-history-page', { method: 'thread/items/list' })
        items.push(...history.data.slice(0, 20).map((entry: any) => entry.item))
        cursor = typeof history.nextCursor === 'string' && history.nextCursor ? history.nextCursor : null
        if (!cursor) break
        if (cursors.has(cursor)) return this.protocolHold('repeated-history-cursor', { method: 'thread/items/list' })
        cursors.add(cursor)
      }
      for (const item of items.reverse()) this.item(item, true, true, { method: 'thread/items/list', id: 0 })
      if (cursor) this.emit({ kind: 'item', history: true, item: { kind: 'notice', id: 'codex-earlier-history', text: 'Showing recent conversation. Earlier messages are preserved in Transcript.', tone: 'info' } })
    }
    if (this.closed) return
    this.initialized = true
    const createdAt = Number.isFinite(result.thread.createdAt) && result.thread.createdAt > 0 ? result.thread.createdAt * 1000 : this.now()
    this.freshThreadCreatedAt = savedThread ? undefined : createdAt
    this.emit({ kind: 'ready', threadId: this.thread!, model: this.model, models: this.offeredModels, createdAt })
    void this.pump()
  }

  private async recentSummary(): Promise<{ items: any[]; earlier: boolean } | undefined> {
    let result
    try {
      result = await this.request('thread/turns/list', { threadId: this.thread, limit: 20, sortDirection: 'desc', itemsView: 'summary' })
    } catch (error) {
      if (error instanceof CodexRequestError && !this.closed) return undefined
      throw error
    }
    if (!Array.isArray(result?.data) || !result.data.length || result.data.some((turn: any) => !Array.isArray(turn?.items))) return
    const items = []
    for (const turn of result.data) {
      for (let i = turn.items.length - 1; i >= 0; i--) {
        const item = turn.items[i]
        if (item?.type !== 'userMessage' && item?.type !== 'agentMessage') continue
        if (!validId(item.id)) return
        items.push(item)
        if (items.length === 100) return { items, earlier: true }
      }
    }
    return items.some(item => item.type === 'userMessage') ? { items, earlier: !!result.nextCursor } : undefined
  }

  private async reconnectTurn(thread: string, turn: string): Promise<void> {
    this.restoringTurn = true
    try {
      if (await this.replaceTransport('Codex stopped during a reply. Evani is checking the same saved conversation.', 'thread/resume')) await this.bootWithRetry({ thread, turn })
    } finally { this.restoringTurn = false }
  }

  private async recoverSavedTurn(turnId: string, idle: boolean): Promise<boolean> {
    // Summary items carry the user-facing reply without loading potentially huge tool outputs.
    const result = await this.request('thread/turns/list', { threadId: this.thread, limit: 5, sortDirection: 'desc', itemsView: 'summary' })
    const saved = Array.isArray(result?.data) && result.data.find((turn: any) => turn?.id === turnId)
    // An abruptly ended process may never write a final event. An idle thread on the new process
    // makes the old in-progress status stale. Keep its saved output and treat the turn as interrupted.
    const status = saved?.status === 'inProgress' && idle ? 'interrupted' : saved?.status
    if (!saved || !['completed', 'failed', 'interrupted'].includes(status)) {
      this.hold('Evani reopened the conversation but could not confirm how the interrupted Codex turn ended. Check its transcript before continuing.')
      return false
    }
    for (const item of Array.isArray(saved.items) ? saved.items : []) {
      if (item?.type !== 'agentMessage') continue
      this.item(item, true)
      if (this.closed) return false
    }
    this.finishTurn({ id: turnId, status, error: saved.error }, true)
    if (!this.closed) this.emit({ kind: 'item', item: { kind: 'notice', id: `codex-recovered-${turnId}`, text: status === 'completed'
      ? 'Evani recovered the completed Codex reply from this conversation.'
      : 'Evani recovered the conversation. The interrupted turn is saved for review, and later messages can continue.', tone: 'info' } })
    this.restoringTurn = false
    return !this.closed
  }

  send(message: CodexChatInput): void {
    if (this.closed) throw new Error('OpenAI chat is held. Try again before sending.')
    this.queued.push(message)
    void this.pump()
  }

  // Stage 6 T9 (a helper on this runtime): a turn is running now (a message can be steered into it), and nothing is running,
  // starting or waiting to be sent (the helper's work is over, or it is paused).
  turnActive(): boolean { return !!this.turn && !this.closed && !this.paused }
  idle(): boolean { return !this.turn && !this.pumping && !this.queued.length && !this.compacting && !this.switchingThread }
  threadId(): string | undefined { return this.thread }

  private requireIdleChat(): string {
    if (!this.thread || !this.initialized || this.closed || this.paused || this.restoringTurn || this.authRecovering ||
        !this.idle() || this.requests.size || this.deps.attach || this.deps.filmSession) {
      throw new Error('Wait until the conversation is ready and the current turn has finished.')
    }
    this.deps.validateTurn?.()
    return this.thread
  }

  // The RPC only acknowledges the request. The turn notifications tell us when it's
  // finished. Never steer a real user message into a compaction turn.
  async compact(automatic = false): Promise<void> {
    const threadId = this.requireIdleChat()
    this.compacting = true
    try {
      if (!this.deps.standIn) {
        await this.readUsage()
        const capacity = codexCapacity(this.usage, this.now())
        if (capacity.state === 'unknown' || capacity.state === 'unavailable' || (automatic && capacity.state !== 'plan')) {
          throw new Error(capacity.reason ?? 'Compaction needs available plan usage.')
        }
      }
      if (!this.initialized || this.closed || this.paused || this.turn || this.queued.length || this.thread !== threadId) {
        throw new Error('The chat changed before compaction could start.')
      }
      this.deps.validateTurn?.()
      await this.request('thread/compact/start', { threadId })
      if (this.compacting && !this.turn && !this.closed) {
        this.compactStart = setTimeout(() => {
          if (this.compacting && !this.turn) this.hold('Codex did not confirm the start of compaction. Check the conversation before continuing.')
        }, this.deps.timeoutMs ?? 45_000)
        this.compactStart.unref?.()
      }
    } catch (e) {
      if (!this.turn) { this.compacting = false; void this.pump() }
      throw e
    }
  }

  // Only after the old thread wrote a handoff note. Ask the same guarded server to create
  // another thread. If work arrived or the account changed, leave the old one selected.
  async freshConversation(expected: string, stillCurrent: () => boolean): Promise<string> {
    if (this.requireIdleChat() !== expected || !stillCurrent()) throw new Error('The active conversation changed before the handoff.')
    this.switchingThread = true
    try {
      const instructions = this.deps.freshInstructions?.() ?? this.deps.instructions
      const result = await this.request('thread/start', this.threadParams(instructions))
      const id = result?.thread?.id
      if (!validId(id) || id === expected) throw new Error('Codex did not start a new conversation.')
      if (this.closed || this.paused || !this.initialized || this.thread !== expected || this.turn || this.queued.length ||
          this.requests.size || !stillCurrent()) throw new Error('The conversation changed while starting the handoff.')
      this.deps.validateTurn?.()
      this.thread = id
      this.deps = { ...this.deps, instructions, threadId: undefined, unusedSession: false }
      this.freshThreadCreatedAt = Number.isFinite(result.thread.createdAt) && result.thread.createdAt > 0 ? result.thread.createdAt * 1000 : this.now()
      this.completedTurns.clear()
      this.lastTurn = undefined
      this.messageTurns.clear()
      this.items.clear()
      this.text.clear()
      this.reconnected = false
      return id
    } finally {
      this.switchingThread = false
      void this.pump()
    }
  }

  setModel(model: string): void { this.model = model }
  setEffort(effort?: string): void { this.effort = effort }

  private async pump(): Promise<void> {
    if (this.pumping || !this.initialized || this.paused || this.authRecovering || this.closed) return
    // Both operations keep their incoming messages queued until a normal turn can take them.
    if (this.compacting || this.switchingThread) return
    this.pumping = true
    try {
      while (this.initialized && !this.paused && !this.authRecovering && !this.closed) {
        if (!this.turn && this.connectorRepairs.size) await this.refreshConnectors()
        if (!this.queued.length || !this.initialized || this.paused || this.authRecovering || this.closed) return
        const message = this.queued.shift()!
        this.sendingId = message.id
        const active = this.turn
        if (active) {
          try {
            await this.request('turn/steer', { threadId: this.thread, expectedTurnId: active, clientUserMessageId: message.id, input: message.input })
            if (!this.completedTurns.has(active)) this.messageTurns.set(message.id, active)
          } catch {
            if (this.closed) return
            // A completed turn can race a steer. Only a rejected steer is queued
            // again; a successful steer is never duplicated as a new turn.
            this.queued.unshift(message)
            if (this.turn === active) return this.hold('Codex could not take your follow-up. The chat is held; try again.')
            continue
          }
        } else {
          // Revalidate each new turn through the supported, non-generating read (a stand-in model has no account to read).
          if (!this.deps.standIn) await this.readUsage()
          if (this.paused || this.authRecovering || this.closed) { this.queued.unshift(message); return }
          const capacity = this.deps.standIn ? null : codexCapacity(this.usage, this.now())
          if (capacity && (capacity.state === 'unknown' || capacity.state === 'unavailable')) return this.hold(capacity.reason ?? 'Codex usage could not be confirmed. Check again.', false, 'usage')
          if (this.deps.filmSession && capacity && capacity.state !== 'plan') return this.hold('Motion requires available ChatGPT plan usage. No credits were authorised.')
          const selection = this.deps.validateTurn?.()
          if (selection) { this.model = selection.model; this.effort = selection.effort }
          this.emit({ kind: 'busy', busy: true })
          const model = this.offeredModels.find((m) => m.id === this.model)
          const effort = model ? allowedModelEffort(model, this.effort) : this.effort
          if (this.deps.filmSession && (!model || effort !== this.effort)) return this.hold('The selected Motion model or effort is unavailable. Choose another level.')
          if (!this.deps.standIn && !model) return this.hold('The selected model is missing from this account. Refresh Models and retry.')
          if (this.effort && effort !== this.effort) {
            this.emit({ kind: 'item', item: { kind: 'notice', id: 'codex-effort-' + message.id, tone: 'info',
              text: this.model + ' is using ' + (effort || 'its default effort') + '. The requested ' + this.effort + ' effort is unavailable.' } })
          }
          this.deps.observe?.('dispatch', { model: this.model, effort })
          const canCorrelate = this.supportsSavedTurns()
          // Bind immediately before dispatch, so a crash with a turn in flight
          // preserves its identity but merely opening a chat saves no empty ID.
          if (this.freshThreadCreatedAt !== undefined) {
            this.deps.beforeFirstTurn?.(this.thread!, this.freshThreadCreatedAt)
            this.freshThreadCreatedAt = undefined
          }
          const result = await this.request('turn/start', { threadId: this.thread, input: message.input, model: this.model, ...(canCorrelate ? { clientUserMessageId: message.id } : {}), ...(effort ? { effort } : {}), approvalPolicy: this.deps.approvalPolicy ?? 'on-request' })
          if (!validId(result?.turn?.id)) return this.protocolHold('invalid-turn-id', { method: 'turn/start', id: 0 })
          // turn/completed can arrive before this response: don't resurrect it.
          if (result.turn.status === 'inProgress' && !this.completedTurns.has(result.turn.id)) this.turn = result.turn.id
          if (!this.completedTurns.has(result.turn.id)) this.messageTurns.set(message.id, result.turn.id)
        }
        this.emit({ kind: 'seen', id: message.id })
      }
    } catch(e) { this.hold(e instanceof CodexAuthError?CODEX_AUTH_REASON:'Codex could not take your message. It remains in the chat; try again.',e instanceof CodexAuthError) }
    finally { this.pumping = false; this.sendingId = undefined; for (const done of this.deliveryWaiters.splice(0)) done() }
  }

  // Unlike an ordinary follow-up, an edit must never fall back to a new turn.
  async reviseBound(id: string, input: CodexChatInput['input'], revisionId?: string): Promise<void> {
    const waiting = this.queued.find((m) => m.id === id)
    if (waiting) { waiting.input = input; return }
    if (this.pumping && !this.messageTurns.has(id)) await new Promise<void>((resolve) => this.deliveryWaiters.push(resolve))
    const turn = this.messageTurns.get(id)
    if (this.closed || this.paused || !this.initialized || !turn || turn !== this.turn || this.completedTurns.has(turn)) throw Error('This OpenAI reply finished before the edit was saved. Your edit is kept.')
    await this.request('turn/steer', { threadId: this.thread, expectedTurnId: turn, clientUserMessageId: revisionId ?? `revision-${id}-${this.next + 1}`, input })
  }

  async interrupt(): Promise<void> {
    if (this.turn && !this.closed && this.initialized) await this.request('turn/interrupt', { threadId: this.thread, turnId: this.turn })
  }

  async pause(): Promise<void> {
    this.paused = true
    for (const controller of this.requests.values()) controller.abort()
    await this.interrupt()
  }

  resume(): void {
    this.paused = false
    void this.pump()
  }

  private noteConnectorFailure(name: unknown, needsSignIn = false): void {
    if (!this.deps.retireForRecovery || !connectorName(name)) return
    const old = this.connectorRepairs.get(name)
    if (old === 'held' || (!old && this.connectorRepairs.size >= 24)) return
    if (needsSignIn || old === 'attempted') {
      this.connectorRepairs.set(name, 'held')
      this.emit({ kind: 'item', item: { kind: 'notice', id: `codex-connector-${name}`, text: needsSignIn
        ? `The ${name} connector needs to be signed in again.` : `The ${name} connector is still unavailable after a reconnect attempt.`, tone: 'info' } })
      return
    }
    this.connectorRepairs.set(name, 'pending')
    if (!this.turn) void this.pump()
  }

  private async refreshConnectors(): Promise<void> {
    const thread = this.thread
    if (!thread || ![...this.connectorRepairs.values()].includes('pending')) return
    // Codex can retain an unchanged MCP client after a configuration reload. Replace the idle
    // process so a dropped connector actually gets a fresh connection, without repeating a tool call.
    const hasSavedWork = !!this.deps.threadId || this.messageTurns.size > 0 || this.completedTurns.size > 0
    try {
      if (!(await this.replaceTransport('An MCP connector disconnected. Evani is reconnecting this chat and its tools.', 'mcpServer/startupStatus/updated'))) return
      // Codex may not have written a rollout yet for a thread that has never accepted a turn.
      // Only a thread opened in this runtime with no sent work can be replaced as an empty thread.
      if (!hasSavedWork) this.thread = undefined
      await this.bootWithRetry(hasSavedWork ? { thread } : undefined)
    } catch {
      this.hold('Evani could not reopen this conversation after an MCP connector disconnected. Your messages remain in the chat.')
    }
  }

  private rememberReply(id: number, turnId: string): void {
    this.reconciledReplies.set(id, turnId)
    if (this.reconciledReplies.size > 32) this.reconciledReplies.delete(this.reconciledReplies.keys().next().value!)
  }

  private finishTurn(turn: { id: string; status: string; error?: any }, recovered = false): void {
    if (this.completedTurns.has(turn.id)) return
    // Permission cards and questions belong to this turn. A later turn on
    // the same transport may reuse a request ID.
    this.cancelTurnRequests()
    const authFailure = turn.status === 'failed' && codexAuthFailure(turn.error)
    const capacityFailure = turn.status === 'failed' && !authFailure && codexCapacityFailure(String(turn.error?.message ?? ''))
    if (capacityFailure) this.noteCapacityFailure()
    this.completedTurns.add(turn.id)
    this.lastTurn = turn.id
    const compacting = this.compacting
    this.compacting = false
    clearTimeout(this.compactStart)
    this.items.clear()
    this.text.clear()
    if (this.completedTurns.size > 1000) this.completedTurns.delete(this.completedTurns.values().next().value!)
    this.turn = undefined
    this.emit({ kind: 'busy', busy: false })
    const inputIds = [...this.messageTurns].filter(([, id]) => id === turn.id).map(([id]) => id)
    for (const id of inputIds) this.messageTurns.delete(id)
    if (this.sendingId && !inputIds.includes(this.sendingId)) inputIds.push(this.sendingId)
    this.emit({ kind: 'done', outcome: turn.status === 'completed' ? 'ok' : turn.status === 'interrupted' ? 'stopped' : 'error', inputIds, ...(compacting ? { compacting: true } : {}) })
    if (capacityFailure) return this.hold('Codex refused further usage. Check the account before continuing.', false, 'usage')
    if (authFailure) return this.hold(CODEX_AUTH_REASON, true)
    if (!recovered && turn.status === 'completed') this.reconnected = false
    void this.pump()
  }

  private acceptDeliveryReceipt(p: { turnId?: unknown; item?: { type?: string; clientId?: unknown } }): void {
    const turnId = p.turnId
    const clientId = p.item?.clientId
    if (p.item?.type !== 'userMessage' || !validId(turnId) || !validId(clientId)) return
    for (const [id, request] of this.pending) {
      if (request.method !== 'turn/start' || request.clientId !== clientId) continue
      clearTimeout(request.timer)
      this.pending.delete(id)
      this.rememberReply(id, turnId)
      this.messageTurns.set(clientId, turnId)
      this.diagnostic('turn-accepted-by-receipt', { method: 'turn/start', id })
      request.resolve({ turn: { id: turnId, status: this.completedTurns.has(turnId) ? 'completed' : 'inProgress' } })
      return
    }
  }

  private receive(message: any): void {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return this.protocolHold('invalid-envelope')
    if (!('method' in message)) {
      const receipt = this.reconciledReplies.get(message.id)
      if (receipt) {
        this.reconciledReplies.delete(message.id)
        if (message.result?.turn?.id !== receipt) this.protocolHold('conflicting-turn-receipt', { method: 'turn/start', id: message.id })
        return
      }
      const pending = this.pending.get(message.id)
      if (!pending || (!('result' in message) && !('error' in message))) return this.protocolHold('unexpected-response', message)
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.error) {
        this.diagnostic(`request-failed${Number.isSafeInteger(message.error?.code) ? `-code-${message.error.code}` : ''}`, { method: pending.method, id: message.id })
        if(codexAuthFailure(message.error)){pending.reject();this.hold(CODEX_AUTH_REASON,true);return}
        if (pending.method === 'thread/resume' && message.error.code === -32600 && this.deps.threadId
          && message.error.message === `no rollout found for thread id ${this.deps.threadId}`) {
          pending.reject(new MissingCodexRollout(pending.method))
          return
        }
        if (codexCapacityFailure(String(message.error?.message ?? ''))) this.noteCapacityFailure()
        else if (pending.method === 'account/rateLimits/read') this.noteUsage({ ...(this.usage ?? { windows: [] }), at: this.now(), partial: false, stale: true, reason: 'Codex could not refresh usage. Check again.' })
        pending.reject()
      }
      else pending.resolve(message.result)
      return
    }
    if (typeof message.method !== 'string' || !message.method) return this.protocolHold('invalid-method', message)
    const p = message.params ?? {}
    // Presence of id distinguishes a request. Even a malformed/null id must
    // never make an approval or execution request look informational.
    if ('id' in message) {
      if (!(typeof message.id === 'string' || (typeof message.id === 'number' && Number.isSafeInteger(message.id)))) return this.protocolHold('invalid-request-id', message)
      if (!supportedRequests.has(message.method)) {
        this.write({ id: message.id, error: { code: -32601, message: 'Unsupported request; chat held.' } })
        return this.protocolHold('unsupported-request', message, p.item)
      }
      if (p.threadId !== this.thread || !this.turn || p.turnId !== this.turn || this.paused || this.restoringTurn) {
        this.write({ id: message.id, error: { code: -32000, message: 'This turn is not active.' } })
        return
      }
      if (this.requests.has(message.id)) return this.protocolHold('duplicate-request-id', message)
      if (this.deps.checkEvent && !this.deps.checkEvent(message.method, p)) return this.hold('OpenAI chat was held because Evani.App couldn’t confirm a step’s safety check.')
      void this.serverRequest(message.id, message.method, p)
      return
    }
    // One app-server may report other threads, including native sub-agents.
    // Those reports must not mutate this chat or reach its item guard.
    if (p.threadId && p.threadId !== this.thread) return this.diagnostic('other-thread-notification', message, p.item)
    if (this.deps.filmSession && message.method === 'model/rerouted') return this.hold('OpenAI rerouted the Motion model. Choose another model and retry.')
    if (this.restoringTurn && /^(?:item|turn)\//.test(message.method)) return
    if (this.deps.checkEvent && !this.deps.checkEvent(message.method, p)) return this.hold('OpenAI chat was held because Evani.App couldn’t confirm a step’s safety check.')
    // On resume Codex sends the saved thread's latest context before any new turn.
    // A previous turn's usage must never overwrite that of a newer turn.
    if (message.method === 'thread/tokenUsage/updated' && this.thread && p.threadId === this.thread && !this.turn &&
        (!this.lastTurn || p.turnId === this.lastTurn)) return this.emit({ kind: 'tokens', usage: p.tokenUsage })
    if (p.turnId && p.turnId !== this.turn) return this.diagnostic('inactive-turn-notification', message, p.item)
    this.deps.observe?.(message.method, p)
    switch (message.method) {
      // These pinned notifications contain no success flag. Let the SDK finish
      // recovery; only an explicit final auth error asks the user to reconnect.
      case 'modelProvider/authRecoveryStarted':
        if(p.provider==='openai')this.authRecovering=true
        return
      case 'modelProvider/authRecoveryCompleted':
        if(p.provider==='openai'){this.authRecovering=false;void this.pump()}
        return
      case 'model/rerouted':
        if (validId(p.toModel) && validId(p.fromModel) && p.turnId && p.turnId === this.turn) {
          this.emit({ kind: 'item', item: { kind: 'notice', id: 'codex-reroute-' + this.turn, tone: 'info',
            text: 'OpenAI routed this reply from ' + p.fromModel.slice(0, 120) + ' to ' + p.toModel.slice(0, 120) + '.' } })
        }
        return
      case 'mcpServer/startupStatus/updated':
        if (p.status === 'ready') this.connectorRepairs.delete(p.name)
        else if (p.status === 'failed') {
          const signIn = p.failureReason === 'reauthenticationRequired' || codexAuthFailure({ message: p.error })
          // A failed optional connector must not restart an unrelated conversation.
          // An actual tool transport failure still invokes the bounded recovery path.
          if (signIn || p.name === 'evani' || this.connectorRepairs.has(p.name)) this.noteConnectorFailure(p.name, signIn)
          else this.diagnostic('optional-connector-unavailable', message)
        }
        return
      case 'turn/started':
        if (!validId(p.turn?.id)) return this.protocolHold('invalid-turn-id', message)
        clearTimeout(this.compactStart)
        if (this.completedTurns.has(p.turn.id)) return this.diagnostic('completed-turn-notification', message)
        if (this.turn && this.turn !== p.turn.id) return this.protocolHold('conflicting-turn-start', message)
        this.turn = p.turn.id
        if (this.sendingId) this.messageTurns.set(this.sendingId, p.turn.id)
        this.emit({ kind: 'busy', busy: true })
        return
      case 'turn/completed':
        if (!validId(p.turn?.id) || !['completed', 'interrupted', 'failed'].includes(p.turn.status)) return this.protocolHold('invalid-turn-completion', message)
        if (this.completedTurns.has(p.turn.id)) return this.diagnostic('completed-turn-notification', message)
        if (this.turn && this.turn !== p.turn.id) return this.protocolHold('conflicting-turn-completion', message)
        return this.finishTurn(p.turn)
      case 'item/started':
      case 'item/completed':
        this.acceptDeliveryReceipt(p)
        if (message.method === 'item/completed' && p.item?.type === 'mcpToolCall' && p.item.status === 'failed' && connectorTransportLost(p.item.error?.message)) this.noteConnectorFailure(p.item.server)
        return this.item(p.item, message.method === 'item/completed', false, message)
      case 'item/agentMessage/delta': {
        if (!validId(p.itemId) || typeof p.delta !== 'string') return this.protocolHold('invalid-agent-delta', message)
        const text = (this.text.get(p.itemId) ?? '') + p.delta
        if (text.length > CODEX_TEXT_LIMIT) return this.protocolHold('message-too-large', message)
        this.text.set(p.itemId, text)
        if (this.text.size > 1000) this.text.delete(this.text.keys().next().value!)
        this.emit({ kind: 'item', item: { kind: 'assistant', id: `codex-${p.itemId}`, text, streaming: true } })
        return
      }
      case 'item/commandExecution/outputDelta': {
        const item = this.items.get(p.itemId)
        if (!item || item.type !== 'commandExecution' || typeof p.delta !== 'string') return this.protocolHold('invalid-command-delta', message, item)
        item.aggregatedOutput = `${item.aggregatedOutput ?? ''}${p.delta}`.slice(-4000)
        return this.item(item, false, false, message)
      }
      case 'item/reasoning/summaryTextDelta': {
        if (!validId(p.itemId) || typeof p.delta !== 'string' || !Number.isInteger(p.summaryIndex)) return this.protocolHold('invalid-reasoning-summary', message)
        const id = `codex-summary-${p.itemId}-${p.summaryIndex}`
        const text = ((this.text.get(id) ?? '') + p.delta).slice(-4000)
        this.text.set(id, text)
        if (this.text.size > 1000) this.text.delete(this.text.keys().next().value!)
        return this.emit({ kind: 'item', item: { kind: 'notice', id, text, tone: 'info' } })
      }
      case 'turn/plan/updated': {
        if (!Array.isArray(p.plan) || p.plan.some((step: any) => typeof step?.step !== 'string' || !['pending', 'inProgress', 'completed'].includes(step.status))) return this.protocolHold('invalid-plan-update', message)
        // Native update_plan must not create a second execution progress stream
        // in the parent chat. Worker plans arrive through their own transport.
        return this.emit({ kind: 'item', item: { kind: 'notice', id: `codex-plan-${this.turn}`, text: DELEGATION_REQUIRED, tone: 'info' } })
      }
      case 'account/rateLimits/updated': return this.noteUsage(parseCodexRateLimits(p, this.now(), true))
      case 'thread/tokenUsage/updated': return this.emit({ kind: 'tokens', usage: p.tokenUsage })
      case 'error':
        if(codexAuthFailure(p.error)){if(p.willRetry===true){this.authRecovering=true;return}return this.hold(CODEX_AUTH_REASON,true)}
        if (codexCapacityFailure(String(p.error?.message ?? p.message ?? ''))) { this.noteCapacityFailure(); return this.hold('Codex reported an error. Your chat is held; try again.', false, 'usage') }
        return this.hold('Codex reported an error. Your chat is held; try again.')
      // Notifications have no response/approval channel. Reporting a new
      // method must not stop streaming or grant the server any permission.
      default: if (!quiet.has(message.method)) this.diagnostic('unknown-notification', message, p.item)
    }
  }

  private noteUsage(usage: CodexUsage): void {
    this.usage = mergeCodexUsage(this.usage, usage)
    this.usageRevision++
    // Emit sparse facts as sparse: another reader may have a newer full snapshot.
    this.emit({ kind: 'usage', usage })
  }

  private async readUsage(): Promise<void> {
    const revision = this.usageRevision
    const at = this.now()
    const value = await this.request('account/rateLimits/read', { excludeResetCreditDetails: true })
    if (revision === this.usageRevision) this.noteUsage(parseCodexRateLimits(value, at))
  }

  private noteCapacityFailure(): void {
    this.noteUsage({ ...(this.usage ?? { windows: [] }), at: this.now(), partial: false, stale: true,
      blocked: 'Codex refused more work on this account. Check its usage again.', blockKind: 'hard' })
  }

  private item(item: any, done: boolean, history = false, context: ProtocolContext = {}): void {
    if (!item || !validId(item.id) || typeof item.type !== 'string') return this.protocolHold('invalid-item', context, item)
    if (done) this.items.delete(item.id)
    else if (item.type === 'commandExecution' || item.type === 'fileChange') this.items.set(item.id, item)
    if (this.items.size > 1000) this.items.delete(this.items.keys().next().value!)
    const id = `codex-${item.id}`
    const emit = (value: ChatItem) => this.emit({ kind: 'item', item: value, ...(history ? { history } : {}) })
    if (item.type === 'agentMessage') {
      const text = typeof item.text === 'string' ? item.text : this.text.get(item.id) ?? ''
      if (done) this.text.delete(item.id)
      else this.text.set(item.id, text)
      if (this.text.size > 1000) this.text.delete(this.text.keys().next().value!)
      emit({ kind: 'assistant', id, text, ...(!done ? { streaming: true } : {}) })
    } else if (item.type === 'userMessage') {
      if (history) emit({ kind: 'user', id, text: (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n'), images: (item.content ?? []).filter((c: any) => c.type === 'image' || c.type === 'localImage').length, time: 0 })
    } else if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
      const command = item.type === 'commandExecution'
      const file = item.type === 'fileChange'
      const name = command ? 'Bash' : file ? 'apply_patch' : `mcp__${item.server}__${item.tool}`
      const content = item.type === 'mcpToolCall' ? item.result?.content : undefined
      const images = done && Array.isArray(content) ? this.deps.toolImages?.(id, content) : undefined
      const output = Array.isArray(content) && content.some(b => b?.type === 'image')
        ? toolResultText(content)
        : String(item.aggregatedOutput ?? (item.result ? JSON.stringify(item.result) : ''))
      emit({ kind: 'tool', id, name, label: command ? String(item.command ?? '').slice(0, 160) : file ? 'Change project files' : String(item.tool ?? ''),
        input: command ? String(item.command ?? '') : JSON.stringify(file ? item.changes ?? [] : item.arguments ?? {}), output: output.slice(-4000), done,
        ...(images?.length ? { images } : {}), ...(item.status === 'failed' || item.status === 'declined' || item.error || item.result?.isError ? { isError: true } : {}) })
    } else if (item.type === 'imageGeneration') {
      // A picture Codex made (src/shared/generatedImages.ts): the owner copies it into the project and says what
      // to show. Only live, finished items: one from history was saved when it was made.
      if (done && !history && this.deps.image) {
        let shown: ChatItem | null = null
        try { shown = this.deps.image(item) } catch { shown = null }
        if (shown) emit(shown)
      }
    } else if (!inertItems.has(item.type)) {
      this.diagnostic(reportedItems.has(item.type) ? 'reported-item' : 'unknown-item', context, item)
      emit({ kind: 'notice', id, text: `Codex did ${protocolName(item.type)}`, tone: 'info' })
    }
  }

  private async serverRequest(id: string | number, method: string, p: any): Promise<void> {
    const context = { id, method }
    const controller = new AbortController()
    const child = this.child
    this.requests.set(id, controller)
    const current = () => this.child === child && !this.closed && this.requests.get(id) === controller
    try {
      let result: unknown
      if (this.deps.protectedProfile && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
        // A native approval may escape the protected profile. Until deny-path
        // preservation across that transition is verified, never broaden it.
        // Normal Evani guard asks already use their cards before this boundary.
        this.write({ id, result: { decision: 'decline' } })
        return this.hold('OpenAI preview cannot safely broaden its execution permissions. This step was held.')
      }
      if (method === 'item/commandExecution/requestApproval') {
        const item = this.items.get(p.itemId)
        const command = p.command ?? item?.command
        if (typeof command !== 'string') return this.protocolHold('missing-approval-command', context, item)
        const allowed = await this.deps.approve('Bash', { command, cwd: p.cwd ?? this.deps.cwd }, p.itemId, controller.signal)
        result = { decision: allowed ? 'accept' : 'decline' }
      } else if (method === 'item/fileChange/requestApproval') {
        const item = this.items.get(p.itemId)
        if (item?.type !== 'fileChange' || !Array.isArray(item.changes) || !item.changes.length) return this.protocolHold('missing-approval-changes', context, item)
        let allowed = true
        for (const change of item.changes) {
          if (!current() || controller.signal.aborted) { allowed = false; break }
          if (typeof change.path !== 'string') return this.protocolHold('invalid-approval-path', context, item)
          if (!await this.deps.approve('Write', { file_path: change.path, content: change.diff ?? '', change: change.kind }, `${p.itemId}-${change.path}`, controller.signal)) { allowed = false; break }
        }
        result = { decision: allowed ? 'accept' : 'decline' }
      } else if (method === 'item/permissions/requestApproval') {
        // Persistent privilege grants could bypass later cards: never grant one.
        result = { permissions: {}, scope: 'turn' }
      } else if (method === 'item/tool/requestUserInput') {
        if (!Array.isArray(p.questions)) return this.protocolHold('invalid-user-questions', context)
        result = { answers: await this.deps.ask(p.questions, controller.signal) }
      } else if (method === 'mcpServer/elicitation/request') {
        // URL/form elicitation is not an Evani.App approval. Refuse instead of
        // accepting a remote form or letting it replace the existing cards.
        result = { action: 'decline' }
      } else {
        this.write({ id, error: { code: -32601, message: 'Unsupported request; chat held.' } })
        return this.protocolHold('unsupported-request', context)
      }
      if (!current()) return
      if (!controller.signal.aborted) this.write({ id, result })
      else this.write({ id, error: { code: -32000, message: 'Turn interrupted.' } })
    } catch {
      if (!current()) return
      if (controller.signal.aborted) return this.write({ id, error: { code: -32000, message: 'Turn interrupted.' } })
      this.write({ id, error: { code: -32000, message: 'Evani.App could not approve this step.' } })
      this.hold('OpenAI chat is held because its approval check did not finish safely.')
    } finally { if (this.requests.get(id) === controller) this.requests.delete(id) }
  }

  private now(): number { return this.deps.now?.() ?? Date.now() }
  private emit(event: CodexChatEvent): void { if (!this.closed) this.events.push(event) }

  private diagnostic(check: string, context: ProtocolContext = {}, item?: { type?: unknown }): void {
    if (this.closed) return
    const kind = Object.prototype.hasOwnProperty.call(context, 'id') ? 'request' : 'notification'
    // Only bounded protocol labels leave the runtime. Never stringify a
    // message, params, IDs, errors, output or approval input here.
    const line = `check=${check} kind=${kind} method=${protocolName(context.method)} itemType=${item ? protocolName(item.type) : 'none'}`
    // The same line again within REPEAT_LOG_MS is counted, not written (disk-writes job, 7 Dec 2026: another thread's
    // mcpServer/startupStatus/updated notes filled the error log line by line); the next one written says how many.
    const at = Date.now()
    const seen = this.logged.get(line)
    if (seen && at - seen.at < REPEAT_LOG_MS) { seen.repeats++; return }
    this.logged.set(line, { at, repeats: 0 })
    if (this.logged.size > 200) this.logged.delete(this.logged.keys().next().value!)
    this.deps.log(seen?.repeats ? `${line} (and ${seen.repeats} more like it before)` : line)
  }
  private logged = new Map<string, { at: number; repeats: number }>()

  private protocolHold(check: string, context: ProtocolContext = {}, item?: { type?: unknown }): void {
    if (this.closed) return
    const method = context.method ?? [...this.pending.values()].at(-1)?.method
    this.diagnostic(check, { ...context, method }, item)
    this.hold(check === 'frame-too-large'
      ? 'This Codex response was too large to display safely (frame-too-large). Your conversation is saved. Check the latest reply before sending again.'
      : `${CODEX_CHAT_PROTOCOL_REASON} (${protocolName(method)}). Update Evani.App before trying again.`, false, 'protocol')
  }

  private hold(reason: string,signedOut=false, cause?: 'protocol' | 'usage'): void {
    if (this.closed) return
    this.emit({ kind: 'held', reason,...(signedOut?{signedOut:true as const}:{}), ...(cause ? { cause } : {}) })
    this.close()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.compactStart)
    this.clearTransportRequests()
    this.items.clear()
    this.text.clear()
    this.events.close()
    try { this.child?.stdin?.end() } catch {}
    if (this.child) this.deps.stop(this.child)
  }
}
