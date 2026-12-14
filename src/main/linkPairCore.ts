// "Link my other PC", the part without Electron (src/main/linkPair.ts wires it in; the words are in
// src/shared/linkPair.ts; tests/linkPair.test.mjs drives it against a stand-in agent, tests/linkPairWiring.test.mjs
// through the Rust shell's own stand-in for Electron, tests/linkPipe.test.mjs the checked pipe).
//
//   - The agent's local API (Evani.Link docs/API.md section 1): its pipe from api-endpoint.json and its token from
//     api-token, both only in its own settings folder. The token lives in this process only, inside the client
//     (scripts/linkPipe.mjs makeCheckedClient): it goes into the Authorization header and nowhere else (never into a
//     view, a log line or an error). Every request is checked on the connection it travels on (API.md 1.3): the
//     pipe's server is the agent's own pid from api-endpoint.json (cross-checked with its fresh heartbeat), its
//     program is evani-link-agent.exe and it runs as this user; the pipe is opened so the server can't act as us.
//   - One pairing at a time, started only by a request from Evani.App's own window, its top frame (senderAllowed):
//     show a code (POST /v1/pairing/offer) or enter one (POST /v1/pairing/join), followed with GET /v1/pairing/{id};
//     Yes is POST /v1/pairing/{id}/confirm, only while the agent asks (confirm_needed), only with both PCs' numbers
//     shown, and only after the main process's own question (a Windows box, ask) was answered Yes. Cancel, No,
//     closing the screen, every error and Quit are DELETE /v1/pairing/{id}. Nothing here ever confirms by itself.
//   - The last step, and the card for a PC already linked: the shared mouse and keyboard (GET/PUT /v1/input, API.md
//     section 7): this PC's "Share mouse and keyboard", whether the other PC may use this one (allowed) and the edge
//     of this screen that leads to it (side). Switching sharing on and letting a PC use this one each need the main
//     process's own question answered Yes too; switching off needs nothing. The window names a PC by its place in
//     the list, never its device id.
//   - The window gets a LinkPairView only: the code while it is shown, the time left, the PCs' names (cleaned:
//     cleanName) and fingerprints and the step. The pairing id, the ticket, the pipe and the token stay here.

import http from 'node:http'
import path from 'node:path'
import type { LinkEndpoint } from './liveLinkCore'
import {
  IDLE_PAIR_VIEW,
  PAIR_VIEW_KEYS,
  SIDES,
  allowQuestion,
  cleanName,
  confirmPcs,
  confirmQuestion,
  inputOf,
  normaliseCode,
  pcsReady,
  problemOf,
  nameLooksLikeHere,
  shareQuestion,
  type LinkPairProblem,
  type LinkPairSide,
  type LinkPairStep,
  type LinkPairView,
  type OwnerQuestion
} from '../shared/linkPair'

// ---- Who may ask ----

// The parts of an IPC event the check reads (Electron's IpcMainInvokeEvent, and the Rust shell's stand-in for it:
// rust-shell/bridge/shim/window.cjs senderEvent).
export interface PairSenderEvent {
  sender: unknown
  senderFrame?: { parent?: unknown; processId?: unknown; routingId?: unknown } | null
}

// Evani.App's own window (ownWindow: health.ts fromOwnWindow, which also refuses the Browser tab's pages), its top
// frame only. The frame is checked the way that holds under both:
//   - Electron: senderFrame is the WebFrameMain that sent it; a sub-frame has a parent, the top frame has none, and
//     the top frame is the window's mainFrame (the same process and routing ids: browserPages.ts checks it so too).
//     A frame that has gone (null) is refused.
//   - The Rust shell: the bridge answers only the main webview's top document on its own origin (shell/src/
//     bridge.rs); its stand-in builds a fresh senderFrame for every call ({ url, top: null }, no parent) and its
//     WebContents has no real mainFrame, so comparing objects would refuse everything (review finding 1).
export function senderAllowed(event: PairSenderEvent, ownWindow: (sender: any) => boolean): boolean {
  if (!event || !ownWindow(event.sender)) return false
  const f = event.senderFrame
  if (!f || typeof f !== 'object') return false
  if (f.parent) return false
  if (typeof f.routingId === 'number' && typeof f.processId === 'number') {
    const main = (event.sender as { mainFrame?: { processId?: unknown; routingId?: unknown } } | null)?.mainFrame
    if (!main || main.processId !== f.processId || main.routingId !== f.routingId) return false
  }
  return true
}

export const NOT_ALLOWED = 'Not allowed: only Evani.App’s Settings can link PCs.'

// The requests the window may make, each by name (linkPair.ts registers them with ipcMain; tests with the shim's).
export function pairHandlers(flow: LinkPairFlow): Record<string, (...args: unknown[]) => unknown> {
  return {
    'linkPair:open': () => flow.open(),
    'linkPair:show': () => flow.show(),
    'linkPair:enter': (code) => flow.enter(typeof code === 'string' ? code.slice(0, 64) : ''),
    'linkPair:confirm': () => flow.confirm(),
    'linkPair:cancel': () => flow.cancel(),
    'linkPair:close': () => flow.close().then(() => flow.view()),
    'linkPair:inputOpen': () => flow.inputOpen(),
    'linkPair:inputSet': (change) => flow.inputSet((change && typeof change === 'object' ? change : {}) as Record<string, unknown>)
  }
}

// Registers them: every one refuses a sender that isn't allowed (above) before anything else.
export function wirePairHandlers(
  ipcMain: { handle(channel: string, fn: (event: any, ...args: any[]) => unknown): void },
  flow: LinkPairFlow,
  o: { ownWindow: (sender: any) => boolean; seen?: (sender: any) => void; registered?: (channel: string) => void }
): void {
  wireOwnWindowHandlers(ipcMain, pairHandlers(flow), o)
}

// The same check for any set of named requests (the setup card's switches too: linkSetupCore.ts setupHandlers).
export function wireOwnWindowHandlers(
  ipcMain: { handle(channel: string, fn: (event: any, ...args: any[]) => unknown): void },
  handlers: Record<string, (...args: unknown[]) => unknown>,
  o: { ownWindow: (sender: any) => boolean; seen?: (sender: any) => void; registered?: (channel: string) => void }
): void {
  for (const [channel, fn] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event: PairSenderEvent, ...args: unknown[]) => {
      if (!senderAllowed(event, o.ownWindow)) throw new Error(NOT_ALLOWED)
      o.seen?.(event.sender)
      return fn(...args)
    })
    o.registered?.(channel)
  }
}

// ---- The client ----

export interface PairCallError {
  status: number // 0: no answer (not running), or the check refused (code not_our_agent / agent_changed)
  code: string
  message: string
}

export interface PairClient {
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, body?: unknown): Promise<any>
}

const callError = (status: number, text: string): PairCallError => {
  try {
    const j = JSON.parse(text)
    return { status, code: String(j?.error?.code ?? ''), message: String(j?.error?.message ?? '').slice(0, 400) }
  } catch {
    return { status, code: '', message: '' }
  }
}

// A plain client over a pipe with Node's own http, for the tests' stand-in agent in this same process only: it
// can't check who serves the pipe. Evani.App itself uses scripts/linkPipe.mjs makeCheckedClient (linkPair.ts).
export function makePairClient(ep: LinkEndpoint, timeoutMs = 15_000): PairClient {
  return {
    call: (method, route, body) =>
      new Promise((resolve, reject) => {
        const data = body === undefined ? '' : JSON.stringify(body)
        const headers: Record<string, string | number> = { Host: 'evani-link', Authorization: `Bearer ${ep.token}`, 'Content-Length': Buffer.byteLength(data) }
        if (data) headers['Content-Type'] = 'application/json'
        const req = http.request({ socketPath: ep.address, path: route, method, headers, timeout: timeoutMs }, (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (c) => (text = (text + c).slice(0, 1 << 20)))
          res.on('end', () => {
            const status = res.statusCode ?? 0
            if (status >= 300) return reject(callError(status, text))
            try {
              resolve(text ? JSON.parse(text) : null)
            } catch {
              reject({ status, code: 'unreadable', message: '' } satisfies PairCallError)
            }
          })
        })
        req.on('timeout', () => req.destroy(new Error('timeout')))
        // No detail from the socket error: it names the pipe, nothing a person needs.
        req.on('error', () => reject({ status: 0, code: 'not_running', message: '' } satisfies PairCallError))
        if (data) req.write(data)
        req.end()
      })
  }
}

// ---- What the agent's own files must agree on (API.md 1.3; the pipe itself is checked per request) ----

export interface PipeServer {
  pid: number // the pipe's server process (GetNamedPipeServerProcessId)
  exe: string // its program file
  sameUser: boolean // it runs as this user
}

export const AGENT_EXE = 'evani-link-agent.exe'

// '' when api-endpoint.json names a process, its fresh heartbeat names the same one and (when given) the pipe's
// server is that process, evani-link-agent.exe, run by this user; otherwise why not (for the log only).
export function agentCheckProblem(ep: LinkEndpoint, heartbeatPid: number | null, server?: PipeServer | null): string {
  if (!ep.pid) return 'api-endpoint.json names no process'
  if (heartbeatPid === null) return 'no fresh heartbeat from the agent'
  if (heartbeatPid !== ep.pid) return `the heartbeat (process ${heartbeatPid}) and api-endpoint.json (process ${ep.pid}) disagree`
  if (server === undefined) return ''
  if (!server) return 'the pipe’s server could not be checked'
  if (server.pid !== ep.pid) return `the pipe is served by process ${server.pid}, not the agent's ${ep.pid}`
  if (path.win32.basename(server.exe).toLowerCase() !== AGENT_EXE) return `the pipe's server is ${path.win32.basename(server.exe) || 'an unknown program'}, not ${AGENT_EXE}`
  if (!server.sameUser) return 'the pipe’s server runs as another user'
  return ''
}

// ---- The flow ----

// Pairing and the shared mouse and keyboard run only through Evani.App's own Evani.Link, while it runs (not a
// side-by-side copy, a test copy, a dev run or a Mac: the built-in view's run is 'unsupported' there), and only with
// the owner's switch on. Never through the Evani.Link installed by hand ('other-copy': Evani.App didn't take it over):
// switching Evani.Link off in Settings stops only Evani.App's own, so whatever was switched on through that copy would
// stay on behind a card saying "off".
export function pairingEnabled(v: { run: string; enabled: boolean }): boolean {
  return v.run === 'running' && v.enabled === true
}

// Why pairing isn't offered now, for the screen.
export function pairingBlock(v: { run: string; enabled: boolean }): LinkPairProblem {
  if (v.enabled !== true || v.run === 'off' || v.run === 'unsupported') return 'off'
  if (v.run === 'other-copy') return 'other-copy'
  return 'not-running'
}

// One Windows box at a time across pairing and the setup card's switches: a second ask while one is up is a No, at
// once (never a queued box the owner didn't open). A box that throws is a No too.
export function oneBoxAtATime(askNow: (q: OwnerQuestion) => Promise<boolean>): (q: OwnerQuestion) => Promise<boolean> {
  let up = false
  return async (q) => {
    if (up) return false
    up = true
    try {
      return (await askNow(q)) === true
    } catch {
      return false
    } finally {
      up = false
    }
  }
}

export interface PairDeps {
  // Evani.Link runs in this copy of Evani.App and the owner's switch is on (Settings › Evani Plus › Evani.Link and screen share).
  enabled(): boolean
  // When not enabled: why (pairingBlock). Left out: 'off'.
  blocked?(): LinkPairProblem
  // A checked client for this PC's agent, or why there is none.
  connect(): Promise<PairClient | { problem: LinkPairProblem; why: string }>
  // The main process's own question (a Windows box: a script in the window can't answer it). true only for Yes.
  ask(q: OwnerQuestion): Promise<boolean>
  now(): number
  log(line: string): void
  changed(v: LinkPairView): void
  // Pairing reached "Linked": a new link starts with everything off (linkSetupCore.ts newLink), a second guard.
  linked?(): void
  // Before this PC's Yes goes to the agent (security review M1): Evani.App's own jobs gate closed and read back
  // (linkJobsGate.ts). true only when it is closed. Screen sharing is switched off by the flow itself, below.
  closeJobs?(): boolean
  // The setup card is switching something on (its Windows box is up, or the change is on its way; linkSetupCore.ts
  // switchingOn): no pairing starts meanwhile, so a late switch-on can't land on a new link (security review S1).
  setupBusy?(): boolean
  pollMs?: number
}

const STEP_OF = new Map<string, (role: 'show' | 'enter') => LinkPairStep>([
  ['waiting_for_other', (r) => (r === 'show' ? 'showing' : 'entering')],
  ['connecting', (r) => (r === 'show' ? 'checking' : 'entering')],
  ['checking', () => 'checking'],
  ['confirm_needed', () => 'confirm'],
  ['waiting_for_other_confirm', () => 'waiting-other'],
  ['paired', () => 'linked']
])
const LIVE_STEPS = new Set<LinkPairStep>(['showing', 'entering', 'checking', 'confirm', 'waiting-other'])
// A code still "waiting" this long after it should have run out is treated as run out.
const EXPIRY_GRACE_MS = 15_000

const isClient = (c: unknown): c is PairClient => typeof (c as PairClient)?.call === 'function'
const asError = (e: unknown): PairCallError => ({ status: Number((e as PairCallError)?.status ?? 0) || 0, code: String((e as PairCallError)?.code ?? ''), message: String((e as PairCallError)?.message ?? '') })
const fp = (p: any): { name: string; fingerprint: string } | null => (p && typeof p === 'object' ? { name: cleanName(p.name), fingerprint: cleanName(p.fingerprint) } : null)
// The check refused the pipe, or the agent is another process now: this client is never used again.
const clientGone = (e: PairCallError) => e.code === 'not_our_agent' || e.code === 'agent_changed'

export class LinkPairFlow {
  private d: PairDeps
  private v: LinkPairView = { ...IDLE_PAIR_VIEW }
  private client: PairClient | null = null
  private id: string | null = null // the agent's pairing id: never in the view
  private here: { name: string; fingerprint: string } | null = null
  private before = new Set<string>() // the linked PCs' ids when this pairing started
  private timer: ReturnType<typeof setTimeout> | null = null
  private gen = 0 // bumped on every start, cancel and close: answers for an older pairing are dropped
  private polling = false
  private asking = false // the main process's question is up: one at a time
  private starting = false // a pairing is being started (before the agent has given its id)

  constructor(deps: PairDeps) {
    this.d = deps
  }

  // What the window may see, and nothing else.
  view(): LinkPairView {
    const out: Record<string, unknown> = {}
    for (const k of PAIR_VIEW_KEYS) out[k] = (this.v as unknown as Record<string, unknown>)[k]
    const v = out as unknown as LinkPairView
    return { ...v, pcs: v.pcs.map((p) => ({ ...p })), linked: [...v.linked], peer: v.peer ? { ...v.peer } : null, input: v.input ? { ...v.input, peers: v.input.peers.map((p) => ({ ...p })) } : null }
  }

  private set(patch: Partial<LinkPairView>): LinkPairView {
    this.v = { ...this.v, ...patch }
    const v = this.view()
    this.d.changed(v)
    return v
  }

  private blocked(): LinkPairProblem {
    try {
      return this.d.blocked?.() ?? 'off'
    } catch {
      return 'off'
    }
  }

  private idle(): Partial<LinkPairView> {
    return { ...IDLE_PAIR_VIEW, linked: this.v.linked, thisPc: this.v.thisPc, firewallMissing: this.v.firewallMissing }
  }

  // Ends the agent's pairing (DELETE), whatever happened here; its answer doesn't matter. The request is written at
  // once (before anything is awaited), so Quit's close() gets it out too.
  private end(id: string | null, why: string): Promise<void> {
    if (!id || !this.client) return Promise.resolve()
    return this.client.call('DELETE', `/v1/pairing/${id}`).then(
      () => this.d.log(`[evani-link] pairing: ended in Evani.Link (${why})`),
      (e) => {
        const err = asError(e)
        // 404 / 409: it had already ended. Anything else: say so; it runs out by itself in 10 minutes.
        if (err.status !== 404 && err.status !== 409) this.d.log(`[evani-link] pairing: ending it failed (${err.code || err.status})`)
      }
    )
  }

  private problem(p: LinkPairProblem, why: string, err?: PairCallError): LinkPairView {
    this.d.log(`[evani-link] pairing: ${p}${why ? ` (${why})` : ''}`)
    this.stopPolling()
    const id = this.id
    this.id = null
    void this.end(id, p)
    if (err && clientGone(err)) this.client = null
    return this.set({ step: 'problem', problem: p, code: '', expiresAt: 0, input: null })
  }

  // Connects, and reads this PC's name, fingerprint, firewall and linked PCs. A problem, or null when ready.
  private async look(): Promise<{ problem: LinkPairProblem; why: string } | null> {
    if (!this.d.enabled()) return { problem: this.blocked(), why: 'not offered now' }
    const c = await this.d.connect()
    if (!isClient(c)) return c
    this.client = c
    let firewallMissing = false
    try {
      const st = await c.call('GET', '/v1/status')
      this.here = fp(st?.device)
      firewallMissing = st?.firewall?.state === 'missing'
      const peers: any[] = (await c.call('GET', '/v1/peers'))?.peers ?? []
      this.before = new Set(peers.map((p) => String(p?.id ?? '').toLowerCase()).filter(Boolean))
      this.set({ linked: peers.map((p) => cleanName(p?.name) || 'Your other PC'), thisPc: this.here?.name ?? '', firewallMissing })
    } catch (e) {
      const err = asError(e)
      if (clientGone(err)) this.client = null
      return { problem: err.code === 'agent_changed' ? 'not-running' : problemOf(err), why: `reading its status: ${err.code || err.status}` }
    }
    if (firewallMissing) return { problem: 'firewall', why: 'its firewall check says the rule is missing' }
    return null
  }

  // The screen opened (or "Back"): the starting choices, with what is linked already.
  async open(): Promise<LinkPairView> {
    if (LIVE_STEPS.has(this.v.step) || this.v.step === 'busy') return this.view()
    this.gen++
    this.stopPolling()
    this.id = null
    this.set({ ...IDLE_PAIR_VIEW, linked: this.v.linked, thisPc: this.v.thisPc })
    if (!this.d.enabled()) return this.set({ step: 'problem', problem: this.blocked() })
    const p = await this.look().catch(() => null)
    // Only "off" shows straight away; anything else waits for a button, so the screen isn't a wall of warnings.
    return this.set({ firewallMissing: p?.problem === 'firewall' || this.v.firewallMissing })
  }

  async show(): Promise<LinkPairView> {
    return this.start('show', null)
  }

  async enter(typed: string): Promise<LinkPairView> {
    // A pairing under way is never dropped by what is typed (only Cancel, No or Close end it).
    if (LIVE_STEPS.has(this.v.step) || this.v.step === 'busy') return this.view()
    const code = normaliseCode(typed)
    if (!code) return this.problem('bad-code', 'what was typed isn’t a code')
    return this.start('enter', code)
  }

  private async start(role: 'show' | 'enter', code: string | null): Promise<LinkPairView> {
    if (LIVE_STEPS.has(this.v.step) || this.v.step === 'busy') return this.view()
    if (this.setupBusy()) return this.problem('setup-busy', 'a setup switch is being switched on')
    const gen = ++this.gen
    this.starting = true
    try {
      return await this.begin(role, code, gen)
    } finally {
      this.starting = false
    }
  }

  private setupBusy(): boolean {
    try {
      return this.d.setupBusy?.() === true
    } catch {
      return true
    }
  }

  // Pairing only on the same network while the pairing audit is open (REPO-35, security review S4): an agent that reads
  // link_scope "internet" pairs with nobody new. An agent without link_scope (before 0.6.1) can't go over an
  // introductions server, so it may pair; a settings read that fails refuses (fails closed).
  private async internetOn(): Promise<boolean | null> {
    try {
      const s = await this.client!.call('GET', '/v1/settings')
      return !!s && typeof s === 'object' && (s as { link_scope?: unknown }).link_scope === 'internet'
    } catch (e) {
      const err = asError(e)
      // An agent with no settings route at all (a stand-in, an old build): nothing to go over the internet with.
      if (err.status === 404 && err.code === 'not_found') return false
      return null
    }
  }

  private async begin(role: 'show' | 'enter', code: string | null, gen: number): Promise<LinkPairView> {
    this.set({ ...this.idle(), step: 'busy', role })
    const p = await this.look()
    // Closed or cancelled meanwhile: close()/cancel() already put the screen back.
    if (gen !== this.gen) return this.view()
    if (p) return this.problem(p.problem, p.why)
    const away = await this.internetOn()
    if (gen !== this.gen) return this.view()
    if (away === null) return this.problem('failed', 'the link settings couldn’t be read before pairing')
    if (away) return this.problem('internet-on', 'Over the internet is on: no new pairing')
    if (this.setupBusy()) return this.problem('setup-busy', 'a setup switch is being switched on')
    let s: any
    try {
      s = role === 'show' ? await this.client!.call('POST', '/v1/pairing/offer') : await this.client!.call('POST', '/v1/pairing/join', { code, ticket: null })
    } catch (e) {
      const err = asError(e)
      // A 400 on the join quotes what was typed: only its code goes in the log.
      return gen === this.gen ? this.problem(problemOf(err), `${role === 'show' ? 'offer' : 'join'} refused: ${err.code || err.status}`, err) : this.view()
    }
    if (gen !== this.gen) {
      // Cancelled while the agent was answering: end the one it just made.
      if (/^[0-9a-f]{32}$/i.test(String(s?.id ?? ''))) await this.end(String(s.id), 'cancelled while starting')
      return this.view()
    }
    this.id = String(s?.id ?? '')
    if (!/^[0-9a-f]{32}$/i.test(this.id)) {
      this.id = null
      return this.problem('failed', 'the agent gave no pairing id')
    }
    this.d.log(`[evani-link] pairing: ${role === 'show' ? 'showing a code on this PC' : 'a code was typed on this PC; looking for the other PC'}`)
    this.apply(s, role)
    if (this.id) this.poll(gen)
    return this.view()
  }

  // One answer from the agent about our pairing.
  private apply(s: any, role: 'show' | 'enter'): void {
    const state = String(s?.state ?? '')
    const peer = fp(s?.peer)
    const peerId = String(s?.peer?.id ?? '').toLowerCase()
    if (state === 'failed' || state === 'expired') {
      this.problem(problemOf({ state, code: s?.error?.code, message: s?.error?.message }), `${state}: ${String(s?.error?.message ?? '').slice(0, 200)}`)
      if (peer?.name) this.set({ peer })
      return
    }
    if (state === 'cancelled') {
      this.stopPolling()
      this.id = null
      this.d.log('[evani-link] pairing: cancelled')
      this.set(this.idle())
      return
    }
    const step = STEP_OF.get(state)?.(role)
    if (!step) return // a state this version doesn't know: wait for the next answer
    const expiresAt = Number(s?.expires_unix) > 0 ? Number(s.expires_unix) * 1000 : this.v.expiresAt
    const code = step === 'showing' && role === 'show' && typeof s?.code === 'string' ? s.code.slice(0, 64) : ''
    const patch: Partial<LinkPairView> = { step, role, code, expiresAt: step === 'showing' ? expiresAt : 0, problem: null }
    if (peer?.fingerprint) {
      patch.peer = peer
      patch.pcs = confirmPcs(this.here, peer)
      patch.alreadyLinked = !!peerId && this.before.has(peerId)
      patch.sameName = nameLooksLikeHere(this.here?.name ?? '', peer.name)
    }
    if (step !== this.v.step) this.d.log(`[evani-link] pairing: ${step}`)
    this.set(patch)
    if (step === 'linked') {
      this.stopPolling()
      this.id = null
      try {
        this.d.linked?.()
      } catch {}
      void this.refreshLinked()
    }
  }

  private async refreshLinked(): Promise<void> {
    try {
      const peers: any[] = (await this.client?.call('GET', '/v1/peers'))?.peers ?? []
      this.set({ linked: peers.map((p) => cleanName(p?.name) || 'Your other PC') })
    } catch {}
  }

  private poll(gen: number): void {
    this.stopPolling()
    const tick = async () => {
      if (gen !== this.gen || !this.id || this.polling) return
      this.polling = true
      try {
        const s = await this.client!.call('GET', `/v1/pairing/${this.id}`)
        if (gen !== this.gen) return
        this.apply(s, this.v.role ?? 'show')
        if (this.v.step === 'showing' && this.v.expiresAt && this.d.now() > this.v.expiresAt + EXPIRY_GRACE_MS) this.problem('expired', 'the code’s time is over')
      } catch (e) {
        if (gen !== this.gen) return
        const err = asError(e)
        this.problem(err.code === 'unknown_pairing' ? 'stopped' : problemOf(err), `following the pairing: ${err.code || err.status}`, err)
      } finally {
        this.polling = false
      }
      if (gen === this.gen && this.id) this.timer = setTimeout(() => void tick(), this.d.pollMs ?? 700)
    }
    this.timer = setTimeout(() => void tick(), this.d.pollMs ?? 700)
  }

  private stopPolling(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  // Yes on this PC: only while the agent asks, for the pairing this screen started, with both PCs' numbers shown, and
  // only once the main process's own question was answered Yes.
  async confirm(): Promise<LinkPairView> {
    if (this.v.step !== 'confirm' || !this.id || !this.client || this.asking) return this.view()
    if (!pcsReady(this.v.pcs)) {
      this.d.log('[evani-link] pairing: Yes refused (both PCs’ numbers aren’t there)')
      return this.view()
    }
    const gen = this.gen
    const id = this.id
    const shown = JSON.stringify(this.v.pcs)
    this.asking = true
    let yes = false
    try {
      yes = (await this.d.ask(confirmQuestion(this.v))) === true
    } catch {
      yes = false
    } finally {
      this.asking = false
    }
    // Only for what the question showed: the same pairing, still asking, the same two lines.
    if (!yes || gen !== this.gen || this.id !== id || this.v.step !== 'confirm' || JSON.stringify(this.v.pcs) !== shown || !this.client) {
      if (!yes) this.d.log('[evani-link] pairing: not confirmed (the Windows box wasn’t answered Yes)')
      return this.view()
    }
    // A new link starts with everything off, before the agent trusts the new PC (security review M1): "Share this screen"
    // off and read back off, the jobs gate closed. If either can't be made sure, this PC doesn't say Yes: the pairing
    // ends with a plain line, so the new PC never sees this screen, even if the screen closes before "Linked".
    if (!(await this.everythingOff(this.client))) {
      if (gen === this.gen) this.problem('sharing-on', 'screen sharing or jobs couldn’t be switched off before the Yes')
      return this.view()
    }
    if (gen !== this.gen || this.id !== id || this.v.step !== 'confirm' || !this.client) return this.view()
    try {
      const s = await this.client.call('POST', `/v1/pairing/${id}/confirm`)
      if (gen === this.gen) {
        this.d.log('[evani-link] pairing: Yes on this PC')
        this.apply(s, this.v.role ?? 'show')
      }
    } catch (e) {
      const err = asError(e)
      if (err.status === 409) return this.view() // not asked yet after all: the next answer says
      if (gen === this.gen) this.problem(err.code === 'unknown_pairing' ? 'stopped' : problemOf(err), `confirm refused: ${err.code || err.status}`, err)
    }
    return this.view()
  }

  // Screen sharing off (PUT, then read back with GET) and the jobs gate closed: true only when both are sure.
  private async everythingOff(c: PairClient): Promise<boolean> {
    let screenOff = false
    try {
      await c.call('PUT', '/v1/screen/share', { sharing: false })
      screenOff = (await c.call('GET', '/v1/screen/share'))?.sharing === false
    } catch (e) {
      this.d.log(`[evani-link] pairing: switching screen sharing off before the Yes failed (${asError(e).code || asError(e).status})`)
    }
    let jobsOff = true
    if (this.d.closeJobs) {
      try {
        jobsOff = this.d.closeJobs() === true
      } catch {
        jobsOff = false
      }
    }
    if (screenOff && jobsOff) this.d.log('[evani-link] pairing: screen sharing and jobs off before the Yes')
    return screenOff && jobsOff
  }

  // Cancel, No, or the screen closed: the agent's pairing really ends (DELETE), then the starting choices.
  async cancel(): Promise<LinkPairView> {
    this.gen++
    this.stopPolling()
    const id = this.id
    this.id = null
    await this.end(id, 'cancelled on this PC')
    return this.set({ ...this.idle(), ...(this.d.enabled() ? {} : { step: 'problem' as const, problem: this.blocked() }) })
  }

  // The screen went away (Settings closed, the window reloaded, Quit): a pairing still under way is cancelled, and
  // a step still under way ("One moment…") is dropped, so the screen opens on its starting choices next time.
  async close(): Promise<void> {
    this.gen++
    this.stopPolling()
    const id = this.id
    this.id = null
    const ending = this.end(id, 'the screen closed')
    if (this.v.step !== 'idle' || id) this.set(this.idle())
    await ending
  }

  // ---- The shared mouse and keyboard ----

  private inputIds: string[] = [] // the agent's device ids, in the order the window numbers them

  private showInput(s: any): LinkPairView {
    const peers: any[] = Array.isArray(s?.peers) ? s.peers : []
    this.inputIds = peers.map((p) => String(p?.id ?? ''))
    return this.set({ step: 'input', problem: null, code: '', expiresAt: 0, input: inputOf(s) })
  }

  // "Set up the shared mouse and keyboard" (after Linked, or on the card for a PC already linked).
  async inputOpen(): Promise<LinkPairView> {
    if (LIVE_STEPS.has(this.v.step) || this.v.step === 'busy') return this.view()
    const gen = ++this.gen
    this.stopPolling()
    if (!this.d.enabled()) return this.problem(this.blocked(), 'not offered now')
    const c = await this.d.connect()
    if (gen !== this.gen) return this.view()
    if (!isClient(c)) return this.problem(c.problem, c.why)
    this.client = c
    try {
      const s = await c.call('GET', '/v1/input')
      return gen === this.gen ? this.showInput(s) : this.view()
    } catch (e) {
      const err = asError(e)
      return gen === this.gen ? this.problem(err.code === 'agent_changed' ? 'not-running' : problemOf(err), `reading the mouse and keyboard: ${err.code || err.status}`, err) : this.view()
    }
  }

  // One change from the owner's click: this PC's switch, or one PC's "may use this PC" or side. Switching sharing on
  // and letting a PC use this one go only after the main process's own question was answered Yes.
  async inputSet(change: { enabled?: unknown; n?: unknown; side?: unknown; allowed?: unknown }): Promise<LinkPairView> {
    if (this.v.step !== 'input' || !this.client || this.asking) return this.view()
    const body: { enabled?: boolean; peers?: { id: string; side?: LinkPairSide; allowed?: boolean }[] } = {}
    if (typeof change?.enabled === 'boolean') body.enabled = change.enabled
    const n = Number(change?.n)
    const id = Number.isInteger(n) && n >= 0 ? this.inputIds[n] : undefined
    if (id && /^[0-9a-f]{64}$/i.test(id)) {
      const p: { id: string; side?: LinkPairSide; allowed?: boolean } = { id }
      if ((SIDES as string[]).includes(String(change?.side))) p.side = change.side as LinkPairSide
      if (typeof change?.allowed === 'boolean') p.allowed = change.allowed
      if (p.side || p.allowed !== undefined) body.peers = [p]
    }
    if (body.enabled === undefined && !body.peers) return this.view()
    // One grant per change, each with its own box: switching sharing on and letting a PC use this one are never sent
    // together (the window's switches send one each; only a script would send both, to get one box for two Yeses).
    if (body.enabled === true && body.peers?.[0].allowed === true) {
      this.d.log('[evani-link] mouse and keyboard: not changed (one change asked to switch sharing on and let a PC in: each needs its own Yes)')
      return this.view()
    }
    const gen = this.gen
    const grants = body.enabled === true || body.peers?.[0].allowed === true
    if (grants) {
      // Switching on names the PCs already let in: they can use this PC again as soon as it is on.
      const allowedNow = (this.v.input?.peers ?? []).filter((p) => p.allowed).map((p) => p.name)
      const q = body.enabled === true ? shareQuestion(allowedNow) : allowQuestion(this.v.input?.peers[n]?.name ?? '')
      this.asking = true
      let yes = false
      try {
        yes = (await this.d.ask(q)) === true
      } catch {
        yes = false
      } finally {
        this.asking = false
      }
      if (!yes || gen !== this.gen || this.v.step !== 'input' || (body.peers && this.inputIds[n] !== id) || !this.client) {
        if (!yes) this.d.log('[evani-link] mouse and keyboard: not changed (the Windows box wasn’t answered Yes)')
        return this.view()
      }
    }
    try {
      const s = await this.client.call('PUT', '/v1/input', body)
      const what = [body.enabled !== undefined ? `sharing ${body.enabled ? 'on' : 'off'}` : '', body.peers?.[0].side ? `side ${body.peers[0].side}` : '', body.peers?.[0].allowed !== undefined ? `allowed ${body.peers[0].allowed}` : ''].filter(Boolean).join(', ')
      this.d.log(`[evani-link] mouse and keyboard: ${what}`)
      return gen === this.gen ? this.showInput(s) : this.view()
    } catch (e) {
      const err = asError(e)
      return gen === this.gen ? this.problem(err.code === 'agent_changed' ? 'not-running' : problemOf(err), `changing the mouse and keyboard: ${err.code || err.status}`, err) : this.view()
    }
  }

  isLive(): boolean {
    return !!this.id && LIVE_STEPS.has(this.v.step)
  }

  // A pairing is under way, counting one still being started (the agent hasn't given its id yet): the setup card's
  // switch-ons wait for it to end (linkSetupCore.ts pairing, security review S1).
  underWay(): boolean {
    return this.starting || this.isLive()
  }
}
