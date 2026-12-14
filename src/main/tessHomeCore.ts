// Global EVANI AI: her own conversation, one continuous Claude Code session that
// lasts across restarts and project switches, separate from every project (its
// working folder is Evani.App's own, never a project's). Typed messages (her
// view) and "Hey Evani" both go through it, one at a time, so there is one EVANI AI.
//
// Each message carries a line about the window, the project notes she hasn't
// seen yet (snippet memory, src/shared/tessSnippets.ts) and the user's words.
// Her system prompt only changes when a setting it mentions does, so the prompt
// cache keeps working. Her tools are the same as before (src/shared/tessTools.ts,
// checked by createTessSession in tessAgent.ts): actions are recorded and the
// window carries them out, gated by who asked (src/shared/tessOrigin.ts).
//
// No Electron here: src/main/tessHome.ts supplies the real session, folders and
// window; the tests pass stand-ins.

import type { ChatItem } from '../shared/types'
import { enforceChoice } from '../shared/modelToggles'
import { dismissWayOf } from '../shared/cardDismiss'
import { STEP_UP_TOOL, TESS_MODEL, TESS_STEP_UP_MODEL, TESS_TIMEOUT_MS, WEATHER_TOOL, tessHomeTurn, tessNow, type TessCallInfo, type TessHomeEvent, type TessHomeState, type TessHomeStatus, type TessPlan, type TessToolSpec } from '../shared/tessTools'
import { snippetUpdates } from '../shared/tessSnippets'
import { StepUp } from './tessStepUpCore'
import { createTessSession, TessFailure, type TessDeps, type TessInput, type TessSession, type ToolResult } from './tessAgent'
import { TessWebGuard, WEB_HOLD_MS, WEB_MAX_MS, WEB_NOTES, denyStep, type WebKind } from './tessWebCore'

export interface HomeSaved {
  sessionId?: string
  account?: string // the Claude account whose folder holds her transcript
  items: ChatItem[] // what her chat shows (the transcript has the rest)
  seen: Record<string, string> // the project notes she has been given, by project id
}

export interface HomeMessage {
  type: 'user'
  message: { role: 'user'; content: string }
  parent_tool_use_id: null
  session_id: string
}

// The running session: its messages, and a way to stop a turn or the whole thing.
export interface HomeQuery extends AsyncIterable<any> {
  interrupt(): Promise<void>
  // The model for her next responses (used to step up for one request and back).
  setModel(model: string): Promise<void>
  close(): void
}

export interface HomeStartOptions {
  cwd: string
  account: string
  system: string
  resume?: string
  tools: readonly TessToolSpec[]
  handle: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
  prompts: AsyncIterable<HomeMessage>
  // Her session's PreToolUse and PostToolUse hook: the web guard (tessWebCore.ts).
  hook: (input: any) => Promise<object>
}

export interface HomeDeps {
  cwd: string // Evani.App's own folder for her (never a project)
  load: () => HomeSaved | null
  save: (saved: HomeSaved) => void
  start: (o: HomeStartOptions) => HomeQuery
  account: () => string // the account to run on when her session starts
  // Her transcript is in another account's folder: copy it so it can be resumed on `to`. False: it can't.
  moveSession?: (sessionId: string, from: string, to: string) => boolean
  emit?: (e: TessHomeEvent) => void
  idleMs?: number // her process stops after this long unused (it resumes on the next message)
  disabled?: () => string | null // why she can't run here (test copies have no Claude)
  weather?: (args: Record<string, unknown>) => Promise<ToolResult> // get_weather (tessWebCore.ts)
  now?: () => Date // tests
  // Restart & update (pauseGateCore.ts): why a new request may not start now (null: it may), and
  // the answer to her next step while Evani.App pauses ({} to go on, or the pausing refusal).
  paused?: () => string | null
  pauseStep?: () => object
}

// One request, as askTess builds it.
export interface HomeTurn {
  input: TessInput
  turnDeps: Pick<TessDeps, 'query' | 'questions' | 'onAction' | 'onProgress' | 'commands'>
  system: string
  tools: readonly TessToolSpec[]
  snippets: Record<string, string> // every project's note now, by project id
  guides?: string[] // project safety guides that apply
  timeoutMs?: number
}

export const HOME_MAX_ITEMS = 300
export const HOME_MAX_TOOL_CALLS = 16
export const HOME_IDLE_MS = 20 * 60_000
const LOGIN = /not logged in|log ?in|\/login|authenticat|api key|credential|unauthori[sz]ed|\b401\b|oauth/i
const LOST_SESSION = /no conversation found|session.*not found|could not (?:find|resume)/i

// Messages for the SDK, one at a time (closed when the session stops).
class Inbox implements AsyncIterable<HomeMessage> {
  private queue: HomeMessage[] = []
  private wake: ((r: IteratorResult<HomeMessage>) => void) | null = null
  private closed = false
  push(m: HomeMessage): void {
    if (this.wake) {
      this.wake({ value: m, done: false })
      this.wake = null
    } else this.queue.push(m)
  }
  close(): void {
    this.closed = true
    this.wake?.({ value: undefined, done: true })
    this.wake = null
  }
  [Symbol.asyncIterator](): AsyncIterator<HomeMessage> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.wake = resolve))
      }
    }
  }
}

interface Live {
  q: HomeQuery
  inbox: Inbox
  system: string
  toolsKey: string
  account: string
  resume?: string
  model?: string
}

interface Outcome {
  result?: any
  error?: TessFailure
  lastText: string
}

interface Turn {
  session: TessSession
  live: Live
  stepUp: StepUp | null // null: she has no step_up tool this time
  calls: number
  lastText: string
  done: (result: any) => void
  fail: (error: unknown) => void
}

// Saved items as the chat shows them; a "Do it?" left from before a restart can't be answered any more.
export function normaliseSaved(raw: Partial<HomeSaved> | null | undefined): HomeSaved {
  const items = Array.isArray(raw?.items) ? raw!.items.filter((i) => i && typeof i === 'object' && typeof (i as any).id === 'string') : []
  return {
    ...(typeof raw?.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw?.account === 'string' ? { account: raw.account } : {}),
    items: items
      .map((i): ChatItem => (i.kind === 'permission' && !i.decided ? { ...i, decided: 'deny', detail: `${i.detail ? `${i.detail} ` : ''}(Not done: Evani.App restarted before you answered.)` } : i))
      .map((i): ChatItem => (i.kind === 'assistant' && i.streaming ? { ...i, streaming: false } : i))
      .slice(-HOME_MAX_ITEMS),
    seen: raw?.seen && typeof raw.seen === 'object' ? { ...raw.seen } : {}
  }
}

export class TessHome {
  private saved: HomeSaved
  private live: Live | null = null
  private turn: Turn | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private status: TessHomeStatus = { busy: false, live: false }
  private idle: ReturnType<typeof setTimeout> | undefined
  private seq = 0
  private current: string | undefined // the request she's working on (its words)
  private cutForRestart = false // pauseForRestart cut her request off: no error notice for it
  private web = new TessWebGuard() // her web steps: allowed or not (new with each session)
  private requestStarted = 0
  private progress: TessDeps['onProgress'] // "Searching the web…" to the window

  private readonly deps: HomeDeps

  constructor(deps: HomeDeps) {
    this.deps = deps
    this.saved = normaliseSaved(deps.load())
  }

  state(): TessHomeState {
    return { ...this.status, items: [...this.saved.items] }
  }

  // The session she would resume (tests; the window doesn't need it).
  sessionId(): string | undefined {
    return this.saved.sessionId
  }

  // One request at a time, in the order they came.
  ask(turn: HomeTurn): Promise<TessPlan> {
    const next = this.chain.then(() => this.run(turn))
    this.chain = next.catch(() => {})
    return next
  }

  // Something the window adds to her chat: what an action did, or a "Do it?" card.
  note(item: ChatItem): void {
    this.add(item)
  }

  // A "Do it?" card answered.
  decide(id: string, allow: boolean): void {
    const item = this.saved.items.find((i) => i.id === id)
    if (item?.kind === 'permission' && !item.decided) this.add({ ...item, decided: allow ? 'allow' : 'deny' })
  }

  // Dismiss on a card in her chat (src/shared/cardDismiss.ts): a "Do it?" card still waiting is Not now (declined, never done),
  // any card then leaves her chat for good. Her chat's own messages are not cards and stay.
  dismiss(id: string): void {
    const i = this.saved.items.findIndex((x) => x.id === id)
    const item = this.saved.items[i]
    if (!item || dismissWayOf(item.kind) === 'none') return
    if (item.kind === 'permission' && !item.decided) this.decide(id, false)
    this.saved.items.splice(this.saved.items.findIndex((x) => x.id === id), 1)
    this.deps.save(this.saved)
    this.deps.emit?.({ kind: 'remove', id })
  }

  // Stop the request she's working on (the conversation carries on).
  async stop(): Promise<void> {
    const t = this.turn
    if (t) await t.live.q.interrupt().catch(() => {})
  }

  // A fresh conversation: the old one stays in Claude Code's history, her chat starts empty.
  reset(): void {
    this.closeLive()
    this.saved = { items: [], seen: {} }
    this.deps.save(this.saved)
    this.deps.emit?.({ kind: 'reset', state: this.state() })
  }

  // Evani.App is closing (or she's been idle): stop her process; the next message resumes it.
  close(): void {
    clearTimeout(this.idle)
    this.closeLive()
  }

  // Restart & update's pause (pause.ts): close her session now. Her
  // conversation is saved as it goes and resumes on her next message. A
  // request she was working on is cut off: her chat says which, so you can ask
  // again (re-running it by itself would mean acting on a plan the window may
  // no longer be in a state to carry out). Null: she wasn't running.
  pauseForRestart(why: 'update' | 'shutdown' = 'update'): { busy: boolean; request?: string } | null {
    clearTimeout(this.idle)
    const busy = !!this.turn && this.status.busy
    const request = busy ? this.current : undefined
    if (!this.live && !busy) return null
    if (busy) {
      this.cutForRestart = true
      const when = why === 'shutdown' ? 'Evani.App closed' : 'Evani.App restarted for its update'
      this.add({
        kind: 'notice',
        id: this.id('n'),
        tone: 'info',
        text: `${when} while I was working on “${(request ?? 'your last request').slice(0, 200)}”, so I stopped there. Ask me again if you still need it.`
      })
    }
    this.closeLive()
    return busy ? { busy, ...(request ? { request } : {}) } : { busy: false }
  }

  // Restart & update's pause, without cutting her off: a request she's working on finishes first
  // (her next step gets the pausing refusal, so she wraps up there), then her session closes and
  // resumes on her next message after the restart. Only past `backstopMs` is the request cut off
  // (pauseForRestart, which says so in her chat). Null: she wasn't running.
  pauseWhenDone(why: 'update' | 'shutdown' = 'update', backstopMs = 10 * 60_000): Promise<{ busy: boolean; request?: string } | null> | { busy: boolean; request?: string } | null {
    if (!(this.turn && this.status.busy)) return this.pauseForRestart(why)
    const working = this.chain
    return new Promise((resolve) => {
      let done = false
      const backstop = setTimeout(() => {
        if (done) return
        done = true
        resolve(this.pauseForRestart(why))
      }, backstopMs)
      ;(backstop as any)?.unref?.()
      void working.then(() => {
        if (done) return
        done = true
        clearTimeout(backstop)
        clearTimeout(this.idle)
        this.closeLive()
        resolve({ busy: false })
      })
    })
  }

  // ---- Inside ----

  private id(kind: string): string {
    return `tess-${kind}-${Date.now().toString(36)}-${(this.seq++).toString(36)}`
  }

  private add(item: ChatItem): void {
    const items = this.saved.items
    const i = items.findIndex((x) => x.id === item.id)
    if (item.time === undefined) item.time = i >= 0 ? items[i].time : Date.now()
    if (i >= 0) items[i] = item
    else items.push(item)
    if (items.length > HOME_MAX_ITEMS) items.splice(0, items.length - HOME_MAX_ITEMS)
    this.deps.save(this.saved)
    this.deps.emit?.({ kind: 'item', item })
  }

  private setStatus(change: Partial<TessHomeStatus>): void {
    this.status = { ...this.status, ...change }
    if (!this.status.busy) delete this.status.busySince
    if (!this.status.steppedUp) delete this.status.steppedUp
    if (!this.status.error) delete this.status.error
    this.deps.emit?.({ kind: 'status', status: { ...this.status } })
  }

  private closeLive(): void {
    const live = this.live
    if (!live) return
    this.live = null
    live.inbox.close()
    try {
      live.q.close()
    } catch {
      // Already gone.
    }
    this.setStatus({ live: false })
  }

  private armIdle(): void {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => !this.turn && this.closeLive(), this.deps.idleMs ?? HOME_IDLE_MS)
    ;(this.idle as any)?.unref?.()
  }

  // Her tools go to the request in progress (a fresh check of names and gates each time).
  private handle = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const t = this.turn
    if (!t) return { text: 'No request is in progress: end your turn.', isError: true }
    if (++t.calls > HOME_MAX_TOOL_CALLS) return { text: 'That is enough steps for one request: end your turn now with a short reply.', isError: true }
    // Her own call, handled here: it only records that she wants the stronger model (tessStepUpCore.ts).
    if (name === STEP_UP_TOOL.name) {
      t.session.calls.push(name)
      return t.stepUp ? t.stepUp.request(args.reason) : { text: 'There is no tool called step_up.', isError: true }
    }
    // Also hers alone: the forecast (it only reads Open-Meteo).
    if (name === WEATHER_TOOL.name) return this.deps.weather ? this.deps.weather(args) : { text: 'There is no tool called get_weather.', isError: true }
    return t.session.handle(name, args)
  }

  // Every step of hers goes through this first (and Chrome steps again after): the web guard.
  // A refusal here holds whatever the permission mode.
  private hook = async (input: any): Promise<object> => {
    const tool = String(input?.tool_name ?? '')
    if (input?.hook_event_name === 'PostToolUse') {
      this.web.after(tool, input.tool_input, input.tool_response)
      return {}
    }
    if (input?.hook_event_name !== 'PreToolUse') return {}
    // Evani.App is pausing to update: refused at this step, so she ends her request here.
    const paused = this.deps.pauseStep?.()
    if (paused && Object.keys(paused).length) return paused
    const verdict = this.web.check(tool, input.tool_input)
    if (!verdict.allow) return denyStep(verdict.reason)
    if (verdict.kind) this.webStep(tool, verdict.kind)
    return {}
  }

  // A web step: the request gets more time (a spoken one has only seconds), and the window says what she's doing.
  private webStep(tool: string, kind: WebKind): void {
    const t = this.turn
    if (!t) return
    t.session.calls.push(tool)
    const now = Date.now()
    const until = Math.min(now + WEB_HOLD_MS, this.requestStarted + WEB_MAX_MS)
    if (until > t.session.holdUntil) t.session.holdUntil = until
    try {
      this.progress?.({ note: WEB_NOTES[kind], holdMs: Math.max(0, until - now) })
    } catch {
      // The window may be gone; the request carries on.
    }
  }

  // Her session, started (or resumed) if it isn't running with this prompt and these tools.
  private ensure(turn: HomeTurn): Live {
    const toolsKey = turn.tools.map((t) => t.name).join(',')
    if (this.live && (this.live.system !== turn.system || this.live.toolsKey !== toolsKey)) this.closeLive()
    if (this.live) return this.live
    const account = this.deps.account()
    let resume = this.saved.sessionId
    if (resume && this.saved.account && this.saved.account !== account) {
      let moved = false
      try {
        moved = this.deps.moveSession?.(resume, this.saved.account, account) ?? false
      } catch {
        moved = false
      }
      if (!moved) {
        resume = undefined
        this.add({ kind: 'notice', id: this.id('n'), tone: 'info', text: 'I couldn’t bring our earlier conversation over to the account I’m on now, so I’m starting a fresh one. Everything above stays here to read.' })
      }
    }
    if (!resume) {
      // A fresh conversation: she gets every project's note again.
      this.saved.sessionId = undefined
      this.saved.seen = {}
    }
    const inbox = new Inbox()
    this.web = new TessWebGuard()
    const q = this.deps.start({ cwd: this.deps.cwd, account, system: turn.system, ...(resume ? { resume } : {}), tools: turn.tools, handle: this.handle, prompts: inbox, hook: this.hook })
    const live: Live = { q, inbox, system: turn.system, toolsKey, account, ...(resume ? { resume } : {}) }
    this.live = live
    this.pump(live)
    this.setStatus({ live: true })
    return live
  }

  private pump(live: Live): void {
    void (async () => {
      let failure: unknown = null
      try {
        for await (const m of live.q) this.onMessage(live, m)
      } catch (e) {
        failure = e
      } finally {
        if (this.live === live) {
          this.live = null
          this.setStatus({ live: false })
        }
        if (this.turn?.live === live) this.turn.fail(failure ?? new Error('EVANI AI’s session stopped.'))
      }
    })()
  }

  private onMessage(live: Live, m: any): void {
    if (!m || typeof m !== 'object') return
    if (m.type === 'system' && m.subtype === 'init') {
      if (m.model) live.model = m.model
      if (typeof m.session_id === 'string' && m.session_id) {
        // Not the conversation asked for: what she'd seen is gone with it.
        if (live.resume && live.resume !== m.session_id) this.saved.seen = {}
        if (this.saved.sessionId !== m.session_id || this.saved.account !== live.account) {
          this.saved.sessionId = m.session_id
          this.saved.account = live.account
          this.deps.save(this.saved)
        }
      }
      return
    }
    // Compacted: older notes may be gone from what she remembers, so she gets them all again next time.
    if (m.type === 'system' && m.subtype === 'compact_boundary') {
      this.saved.seen = {}
      this.deps.save(this.saved)
      return
    }
    const t = this.turn
    if (!t || t.live !== live) return
    if (m.type === 'assistant' && !m.parent_tool_use_id) {
      const text = (m.message?.content ?? []).flatMap((c: any) => (c?.type === 'text' ? [String(c.text)] : [])).join('')
      if (text.trim()) t.lastText = text
    } else if (m.type === 'result') t.done(m)
  }

  private async run(turn: HomeTurn, retried = false): Promise<TessPlan> {
    const why = this.deps.disabled?.()
    if (why) return { ok: false, reason: 'failed', error: why }
    // Restart & update is pending: nothing new starts (her chat says so; ask again after).
    const held = this.deps.paused?.()
    if (held) {
      if (!retried) this.add({ kind: 'user', id: this.id('u'), text: turn.input.utterance, images: 0, time: Date.now() })
      this.add({ kind: 'notice', id: this.id('n'), tone: 'info', text: `${held} Ask me again once Evani.App is back.` })
      return { ok: false, reason: 'failed', error: held }
    }
    clearTimeout(this.idle)
    const started = Date.now()
    if (!retried) this.add({ kind: 'user', id: this.id('u'), text: turn.input.utterance, images: 0, time: started })
    this.current = turn.input.utterance
    this.cutForRestart = false
    const session = createTessSession(turn.input, { ...turn.turnDeps, timeoutMs: turn.timeoutMs })
    let live: Live
    try {
      live = this.ensure(turn)
    } catch (e) {
      return this.failed(new TessFailure('failed', (e as Error).message), session)
    }
    // Her web allowance starts again with each request.
    this.web.newRequest()
    this.requestStarted = started
    this.progress = turn.turnDeps.onProgress
    const { block, seen } = snippetUpdates(turn.snippets, this.saved.seen)
    const text = tessHomeTurn({
      utterance: turn.input.utterance,
      projects: turn.input.projects,
      ui: turn.input.ui,
      updates: block,
      origin: turn.input.origin,
      followUp: turn.input.followUp,
      guides: turn.guides,
      accounts: turn.input.accounts,
      now: tessNow(this.deps.now?.() ?? new Date())
    })
    this.saved.seen = seen
    this.deps.save(this.saved)
    this.setStatus({ busy: true, busySince: started, error: undefined })
    const timeoutMs = turn.timeoutMs ?? TESS_TIMEOUT_MS

    // One request on the normal model; if she asked to step up and her turn ended cleanly, the
    // same request again on the strong model. She is put back on the normal model afterwards
    // whatever happens (finally), and the strong model is never saved.
    // Either model switched off in Settings > Models: the nearest that's on (src/shared/modelToggles.ts).
    const stepUp = new StepUp({
      normal: enforceChoice(TESS_MODEL).model,
      strong: enforceChoice(TESS_STEP_UP_MODEL).model,
      setModel: (m) => live.q.setModel(m),
      onChange: (up) => this.setStatus({ steppedUp: up })
    })
    const canStepUp = turn.tools.some((t) => t.name === STEP_UP_TOOL.name)
    let outcome: Outcome
    try {
      outcome = await this.exchange(live, session, stepUp, canStepUp, text, timeoutMs)
      const clean = !outcome.error && outcome.result?.subtype === 'success' && !outcome.result?.is_error
      if (canStepUp && stepUp.shouldEngage(clean) && (await stepUp.engage())) {
        outcome = await this.exchange(live, session, stepUp, canStepUp, stepUp.continuation(), timeoutMs)
      }
    } finally {
      // Back to her default. If the session won't take it, close it: the next message starts on the default.
      if (!(await stepUp.restore()) && this.live === live) this.closeLive()
    }
    this.turn = null
    this.setStatus({ busy: false })
    this.armIdle()
    return this.finish(turn, live, session, outcome, started, retried)
  }

  // One message to her session and her turn's end (or its failure or time limit).
  private exchange(live: Live, session: TessSession, stepUp: StepUp, canStepUp: boolean, text: string, timeoutMs: number): Promise<Outcome> {
    return new Promise<Outcome>((resolve) => {
      let timedOut = false
      let timer: ReturnType<typeof setTimeout>
      let settled = false
      const settle = (r: { result?: any; error?: TessFailure }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ...r, lastText: rec.lastText })
      }
      const arm = (ms: number) => {
        timer = setTimeout(() => {
          const until = session.holdUntil
          if (until > Date.now()) return arm(until - Date.now())
          timedOut = true
          void live.q.interrupt().catch(() => {})
          // No end to the turn after the interrupt: stop the session (the next message resumes it).
          timer = setTimeout(() => {
            if (this.live === live) this.closeLive()
            settle({ error: new TessFailure('timeout', `No answer within ${Math.round(timeoutMs / 1000)} s.`) })
          }, 4000)
        }, ms)
      }
      const rec: Turn = {
        session,
        live,
        stepUp: canStepUp ? stepUp : null,
        calls: 0,
        lastText: '',
        done: (result) => settle(timedOut ? { error: new TessFailure('timeout', `No answer within ${Math.round(timeoutMs / 1000)} s.`) } : { result }),
        fail: (e) => {
          const message = (e as Error)?.message || String(e)
          settle({ error: e instanceof TessFailure ? e : new TessFailure(LOGIN.test(message) ? 'login' : 'failed', message) })
        }
      }
      this.turn = rec
      arm(timeoutMs)
      live.inbox.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' })
    })
  }

  private async finish(turn: HomeTurn, live: Live, session: TessSession, outcome: Outcome, started: number, retried: boolean): Promise<TessPlan> {
    // Her saved conversation couldn't be resumed: start a fresh one and send this again.
    if (outcome.error && !retried && live.resume && LOST_SESSION.test(outcome.error.message)) {
      this.saved.sessionId = undefined
      this.saved.seen = {}
      if (this.live === live) this.closeLive()
      return this.run(turn, true)
    }
    if (outcome.error) return this.failed(outcome.error, session)

    const r = outcome.result
    const usage: any = r.usage ?? {}
    const call: TessCallInfo = {
      model: live.model ?? '',
      models: Object.keys(r.modelUsage ?? {}),
      effort: '',
      latencyMs: Date.now() - started,
      apiMs: r.duration_api_ms,
      turns: r.num_turns ?? 0,
      inputTokens: usage.input_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      costUsd: r.total_cost_usd ?? 0,
      tools: session.calls
    }
    let reply = ''
    if (r.subtype === 'success' && !r.is_error) reply = String(r.result || outcome.lastText || '')
    else if (r.subtype === 'error_max_turns' || (r.subtype !== 'success' && session.actions.length)) reply = outcome.lastText
    else {
      const message = (Array.isArray(r.errors) && r.errors.join('; ')) || r.result || r.subtype || 'Claude reported an error.'
      return this.failed(new TessFailure(LOGIN.test(message) ? 'login' : 'failed', message, call), session)
    }
    reply = reply.trim()
    const shown = reply || session.clarify?.question || ''
    if (shown) this.add({ kind: 'assistant', id: this.id('a'), text: shown })
    const actions = session.clarify ? session.actions.filter((a) => a.gate === 'run') : session.actions
    return { ok: true, reply, actions, ...(session.clarify ? { clarify: session.clarify } : {}), call }
  }

  private failed(f: TessFailure, session: TessSession): TessPlan {
    if (this.cutForRestart) {
      // Cut off by the pause: her chat already says so.
      this.cutForRestart = false
      return { ok: false, reason: f.reason, error: 'Stopped for Evani.App’s restart.', call: { ...f.call, tools: session.calls } }
    }
    const text =
      f.reason === 'login'
        ? 'I can’t reach Claude: no account is signed in. Sign in from the account menu, then ask me again.'
        : f.reason === 'timeout'
          ? 'That took too long, so I stopped. Ask me again?'
          : `Something went wrong: ${f.message}`
    this.add({ kind: 'notice', id: this.id('e'), tone: 'error', text })
    this.setStatus({ error: f.message })
    return { ok: false, reason: f.reason, error: f.message, call: { ...f.call, tools: session.calls } }
  }
}
