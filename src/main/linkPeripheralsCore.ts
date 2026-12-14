// "Allow peripherals", the part without Electron (src/main/linkPeripherals.ts wires it in; the words and the state rules
// are src/shared/linkPeripherals.ts; tests/linkPeripherals.test.mjs runs two of these against a stand-in link).
//
//   - One switch, mirrored: a change here is applied on this PC first (saved, then this PC's agent), then sent to every
//     linked PC on the same Evani account over Evani.Link's app messages (channel "evani.peripherals", as Sync with…
//     sends "evani.sync"). A PC that gets it applies it the same way. Both PCs raise their notice from the applied change.
//   - When two PCs see each other again (a link that comes up, Evani.App starting), each sends its state with "reply"
//     and the higher counter wins (shared/linkPeripherals.ts wins).
//   - Only a PC signed in to the same Evani account takes it, and only such a PC is granted anything here. One that
//     never answers on the channel is an older Evani.App ("old"): nothing is lent to it, the switch can't go on for it,
//     and the card says why. Nothing fails silently: every refusal or failure is a line on the card and in the log.
//   - Switching it on here waits for the main process's Windows box (No first) and never while a pairing is under way;
//     switching off goes at once. A message can only say on or off: it never unlinks, switches Evani.Link off or touches
//     the release keys (Ctrl+Alt+Esc, the agent's own).
//   - On this PC's agent: Evani.Link 0.6.3+ has PUT /v1/peripherals (per PC: keyboard, mouse, screen, camera, mic; streams
//     only on demand). An older agent answers 404: then the old routes do the same for keyboard, mouse and screen
//     (PUT /v1/input, PUT /v1/screen/share), and camera and mic aren't offered.
//   - The first state, when none is saved: on if this PC already shared its mouse and keyboard, else off (n 0).
//   - Evani.Link 0.6.4 (API.md 10 to 12): a PC the agent lists with `chosen: false` (just updated) is given the remembered
//     switch once; GET /v1/camera says whether this PC's one-time camera setup is done (the card offers it, linkAgent.ts
//     linkAgent:setUpCamera); GET /v1/mic lists the PCs lending their microphone, heard only on the owner's Listen click
//     (linkMicCore.ts), and stopped first thing whenever the switch goes off.

import type { PairClient } from './linkPairCore'
import {
  ADOPTED_OFF,
  BOX_CLOSED,
  EMPTY_PERIPHERALS,
  PEER_ANSWER_MS,
  SLOW_OFF,
  SLOW_ON,
  NOT_TAKEN,
  SWITCH_LIMIT_MS,
  didntAnswer,
  OFF_STATE,
  PARTLY_OFF,
  blockedWhy,
  cantReach,
  changeNotice,
  changed,
  messageBody,
  parseMessage,
  peripheralsQuestion,
  plainName,
  stateOf,
  wins,
  type PeerStand,
  type PeripheralsState,
  type PeripheralsView
} from '../shared/linkPeripherals'
import { refusalWords } from './syncLinkCore'
import type { MicView } from './linkMicCore'

const PC_ID = /^[0-9a-f]{64}$/

// One linked PC as the agent lists it (GET /v1/peers).
export interface PeriphPeer {
  id: string
  name: string
  linked: boolean // link "ready"
  mismatch: boolean // link "update_needed": another Evani.Link version
}

export function periphPeerOf(p: any): PeriphPeer | null {
  const id = String(p?.id ?? '').toLowerCase()
  if (!PC_ID.test(id)) return null
  return { id, name: plainName(p?.name) || 'Your other PC', linked: p?.link === 'ready', mismatch: p?.link === 'update_needed' }
}

// The app-message calls it needs (syncLinkCore.ts makeSyncLink on PERIPHERALS_CHANNEL gives them).
export interface PeriphLink {
  send(to: string, id: string, body: string): Promise<'delivered' | 'queued'>
  receive(after: number, waitMs: number): Promise<{ messages: { seq: number; from: string; id: string; body: string }[]; next: number }>
  ack(upTo: number): Promise<void>
}

export interface PeriphStore {
  read(): unknown // the saved state, or null/undefined when none
  write(s: PeripheralsState): void
}

export interface PeriphDeps {
  client(): Promise<PairClient | null> // this PC's agent, checked (null: off or not answering)
  link: PeriphLink
  account(): string // a hash of the Evani account this PC is signed in to ('' when it isn't)
  store: PeriphStore
  ask(q: ReturnType<typeof peripheralsQuestion>): Promise<boolean>
  pairing(): boolean // a pairing is under way: no switch-on
  notify(text: string): void // the Windows notice (both PCs, from the applied change)
  log(line: string): void
  now(): number
  newId(): string // 32 hex
  changed(): void // the view changed
  mic?: { start(id: string, name: string): boolean; stop(why?: string): void; view(): MicView } // linkMicCore.ts
  switchMs?: number // this PC's part of a click, the Windows box not counted (SWITCH_LIMIT_MS; tests give less)
  answerMs?: number // a PC not heard from yet, after a change was sent to it (PEER_ANSWER_MS; tests give less)
}

// One click on the switch, while it runs: its time limit pauses while the Windows box is up.
interface SwitchRun {
  on: boolean
  phase: 'queue' | 'box' | 'agent' | 'done'
  timedOut: boolean
  prev: PeripheralsState | null // the state before this click's change (put back when it runs out of time)
  pause(): void
  resume(): void
}

// Not heard from this long after a hello while linked: an Evani.App without the switch.
export const OLD_AFTER_MS = 45_000
// A PC not in step is asked again this often (it may have updated, or opened Evani.App).
export const HELLO_AGAIN_MS = 120_000

interface PeerRec {
  id: string
  name: string
  linked: boolean
  mismatch: boolean
  stand: PeerStand
  helloAt: number // our last hello while it was linked (0: none since it linked)
  heardAt: number
  problem: string // a send that failed, in plain words
  agentOld: boolean // its agent says update_needed (GET /v1/peripherals state)
  sending: boolean // a change is on its way to it (the card says "Waiting for <name>…")
  askedAt: number // a change was sent to it before it was heard from: it answers by askedAt + answerMs (0: none)
}

export class PeripheralsFlow {
  private d: PeriphDeps
  private state: PeripheralsState = { ...OFF_STATE }
  private loaded = false
  private me: { id: string; name: string } = { id: '', name: '' }
  private peers = new Map<string, PeerRec>()
  private notice = ''
  private failed = ''
  private camera = false
  private mic = false
  private newRoute: boolean | null = null // the agent has /v1/peripherals (null: not asked yet)
  private cameraSetup = '' // GET /v1/camera setup: ready, not_set_up, update_needed, unsafe, unsupported ('' unknown)
  private cameraSetupText = ''
  private cameraSources = 0 // linked PCs lending this PC their camera now
  private micSources: { id: string; name: string }[] = [] // GET /v1/mic sources
  private unchosen = new Set<string>() // PCs the agent lists with chosen: false (given the remembered switch once)
  private after = 0
  private line: Promise<unknown> = Promise.resolve()
  private outbox: Promise<unknown> = Promise.resolve() // the other PCs' part of a change, in order, never awaited by a click
  private calls = 0 // calls to this PC's Evani.Link (for the timing lines in the log)

  constructor(deps: PeriphDeps) {
    this.d = deps
  }

  // One change at a time: a click here and a message from the other PC never interleave.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.line.then(fn, fn)
    this.line = run.catch(() => undefined)
    return run
  }

  current(): PeripheralsState {
    return { ...this.state }
  }

  view(): PeripheralsView & { failed: string } {
    const peers = [...this.peers.values()].map((p) => ({ name: p.name, stand: p.stand, pending: p.sending || (p.askedAt > 0 && p.stand === 'waiting'), problem: p.problem }))
    const signedIn = !!this.d.account()
    const why = blockedWhy({ signedIn, peers })
    // A PC that can't take it (older, another account) leaves the switch off on the card.
    const live = peers.length === 0 || peers.some((p) => p.stand === 'ok' || p.stand === 'waiting')
    const problems = [...this.peers.values()].map((p) => p.problem).filter(Boolean)
    const on = this.state.on && live && signedIn
    const mic = this.d.mic?.view()
    const cameraNeeds = ['not_set_up', 'update_needed', 'unsafe'].includes(this.cameraSetup)
    return {
      ...EMPTY_PERIPHERALS,
      on,
      peers,
      camera: this.camera,
      mic: this.mic,
      notice: this.notice,
      why,
      cameraSetup: on && cameraNeeds && this.cameraSources > 0 ? this.cameraSetupText || 'Set up the camera (needs a one-time OK from Windows).' : '',
      micFrom: on ? (mic?.listening ? mic.from : (this.micSources[0]?.name ?? '')) : '',
      listening: on && mic?.listening === true,
      micLine: mic?.line ?? '',
      failed: this.failed || problems[0] || ''
    }
  }

  // The saved state, or the first one from the old switches (this PC's "Share keyboard and mouse").
  private async load(c: PairClient | null): Promise<boolean> {
    if (this.loaded) return true
    let saved: unknown = null
    try {
      saved = this.d.store.read()
    } catch {}
    const s = stateOf(saved)
    if (s) {
      this.state = s
      this.loaded = true
      return true
    }
    if (!c) return false
    try {
      const input = await c.call('GET', '/v1/input')
      this.state = { on: input?.enabled === true, n: 0, by: '', at: 0 }
      this.d.log(`[evani-link] peripherals: first state ${this.state.on ? 'on' : 'off'} (from this PC’s mouse and keyboard sharing)`)
    } catch {
      return false
    }
    this.save()
    this.loaded = true
    return true
  }

  private save(): void {
    try {
      this.d.store.write(this.state)
    } catch (e) {
      this.d.log(`[evani-link] peripherals: the state couldn’t be saved (${(e as Error)?.message ?? e})`)
    }
  }

  // Every few seconds while Evani.Link runs: who is linked, hellos to PCs that came back, older PCs found out.
  async tick(): Promise<void> {
    const c = await this.d.client()
    if (!c) return
    await this.load(c)
    try {
      const s = await c.call('GET', '/v1/status')
      const id = String(s?.device?.id ?? '').toLowerCase()
      if (PC_ID.test(id)) this.me = { id, name: plainName(s?.device?.name) }
    } catch {}
    let list: PeriphPeer[] = []
    try {
      const r = await c.call('GET', '/v1/peers')
      list = (Array.isArray(r?.peers) ? r.peers : []).map(periphPeerOf).filter((p: PeriphPeer | null): p is PeriphPeer => !!p)
    } catch {
      return
    }
    await this.readAgent(c)
    await this.putUnchosen()
    if (!this.state.on) this.d.mic?.stop('')
    const now = this.d.now()
    const seen = new Set<string>()
    let moved = false
    for (const p of list) {
      seen.add(p.id)
      let rec = this.peers.get(p.id)
      if (!rec) {
        rec = { id: p.id, name: p.name, linked: false, mismatch: false, stand: 'waiting', helloAt: 0, heardAt: 0, problem: '', agentOld: false, sending: false, askedAt: 0 }
        this.peers.set(p.id, rec)
        moved = true
      }
      rec.name = p.name
      rec.mismatch = p.mismatch
      if (p.linked !== rec.linked) {
        rec.linked = p.linked
        rec.helloAt = 0 // it came back (or went): a fresh hello once it is linked
        moved = true
      }
      if (rec.mismatch && rec.stand !== 'old') {
        rec.stand = 'old'
        moved = true
      }
    }
    for (const id of [...this.peers.keys()]) if (!seen.has(id)) (this.peers.delete(id), (moved = true))
    for (const rec of this.peers.values()) {
      if (!rec.linked || rec.mismatch) continue
      const quiet = rec.heardAt < rec.helloAt
      if (rec.helloAt && quiet && now - rec.helloAt >= OLD_AFTER_MS && rec.stand === 'waiting') {
        rec.stand = 'old'
        this.d.log('[evani-link] peripherals: a linked PC never answered: an Evani.App without Allow peripherals')
        moved = true
      }
      if (!rec.helloAt || (rec.stand !== 'ok' && now - rec.helloAt >= HELLO_AGAIN_MS)) await this.sendTo(rec, true)
    }
    if (moved) this.d.changed()
  }

  // What this PC's agent can lend (Evani.Link 0.6.3+), and which PCs it says are on another version.
  private async readAgent(c: PairClient): Promise<void> {
    if (this.newRoute === false) return
    try {
      const r = await c.call('GET', '/v1/peripherals')
      this.newRoute = true
      this.camera = r?.supports?.camera === true
      this.mic = r?.supports?.mic === true
      for (const p of Array.isArray(r?.peers) ? r.peers : []) {
        const id = String(p?.id ?? '').toLowerCase()
        const rec = this.peers.get(id)
        if (rec) rec.agentOld = p?.state === 'update_needed'
        if (rec && p?.chosen === false) this.unchosen.add(id)
        else this.unchosen.delete(id)
      }
    } catch (e) {
      if ((e as { status?: number })?.status === 404) {
        this.newRoute = false
        this.camera = false
        this.mic = false
      }
    }
    if (this.newRoute !== true) {
      this.cameraSetup = ''
      this.micSources = []
      return
    }
    try {
      const cam = await c.call('GET', '/v1/camera')
      this.cameraSetup = typeof cam?.setup === 'string' ? cam.setup : ''
      this.cameraSetupText = typeof cam?.setup_text === 'string' ? cam.setup_text.slice(0, 300) : ''
      this.cameraSources = Array.isArray(cam?.sources) ? cam.sources.length : 0
    } catch {
      this.cameraSetup = ''
    }
    try {
      const mic = await c.call('GET', '/v1/mic')
      this.micSources = (Array.isArray(mic?.sources) ? mic.sources : [])
        .map((x: any) => ({ id: String(x?.id ?? '').toLowerCase(), name: plainName(x?.name) || 'Your other PC' }))
        .filter((x: { id: string }) => PC_ID.test(x.id))
    } catch {
      this.micSources = []
    }
    // The microphone heard here is no longer lent: stop at once.
    const heard = this.d.mic?.view()
    if (heard?.listening && !this.micSources.some((x) => x.name === heard.from)) this.d.mic?.stop(`${heard.from} no longer lends its microphone.`)
  }

  // Evani.Link 0.6.4 lists a PC it hasn't been told about yet with chosen: false (API.md 11): it is given the remembered
  // switch once. On only for a PC in step (heard from, same account); off for any PC that isn't an older one.
  private async putUnchosen(): Promise<void> {
    if (!this.unchosen.size || !this.loaded || this.newRoute !== true) return
    await this.serial(async () => {
      const on = this.state.on
      const ids = [...this.unchosen].filter((id) => {
        const rec = this.peers.get(id)
        return !!rec && (on ? rec.stand === 'ok' : rec.stand !== 'old')
      })
      if (!ids.length) return
      const ok = await this.putPeers(await this.d.client(), ids.map((id) => ({ id, allowed: on })))
      if (ok) for (const id of ids) this.unchosen.delete(id)
      this.d.log(`[evani-link] peripherals: the remembered ${on ? 'on' : 'off'} given to ${ids.length} PC(s) Evani.Link hadn’t been told about${ok ? '' : ' (not confirmed)'}`)
    })
  }

  // The owner's Listen click: the other PC's microphone, played in Evani.App, only while Allow peripherals is on. Listen
  // off, or the switch going off, stops it at once.
  listen(on: unknown): PeripheralsView & { failed: string } {
    if (on !== true) {
      this.d.mic?.stop('')
      return this.view()
    }
    const src = this.micSources[0]
    if (!this.view().on || !src || !this.d.mic) return this.view()
    this.d.mic.start(src.id, src.name)
    return this.view()
  }

  private async sendTo(rec: PeerRec, reply: boolean): Promise<void> {
    const body = messageBody({ state: this.state, acct: this.d.account(), name: this.me.name, reply })
    if (reply && rec.linked) rec.helloAt = this.d.now()
    try {
      await this.d.link.send(rec.id, this.d.newId(), body)
      if (rec.problem) (rec.problem = ''), this.d.changed()
    } catch (e) {
      rec.problem = cantReach(rec.name, refusalWords(e, 'message'))
      this.d.log(`[evani-link] peripherals: sending to a linked PC failed (${(e as { code?: string })?.code ?? 'error'})`)
      this.d.changed()
    }
  }

  // Messages from the other PCs, as they arrive.
  async poll(waitMs: number): Promise<number> {
    const r = await this.d.link.receive(this.after, waitMs)
    for (const m of r.messages) await this.serial(() => this.take(m.from, m.body))
    if (r.next > this.after) {
      this.after = r.next
      await this.d.link.ack(r.next).catch(() => undefined)
    }
    return r.messages.length
  }

  private async take(from: string, body: string): Promise<void> {
    const m = parseMessage(body)
    const rec = this.peers.get(from)
    // From a PC that isn't linked (the agent stamps `from`), or not a message of ours: dropped.
    if (!m || !rec) {
      this.d.log('[evani-link] peripherals: a message dropped (not one of ours, or from a PC that isn’t linked)')
      return
    }
    await this.load(await this.d.client())
    rec.heardAt = Math.max(this.d.now(), rec.helloAt + 1)
    if (rec.askedAt) {
      this.d.log(`[evani-link] peripherals: a linked PC answered ${Math.max(0, this.d.now() - rec.askedAt)} ms after the change was sent`)
      rec.askedAt = 0
    }
    if (m.name) rec.name = m.name
    const mine = this.d.account()
    if (!mine || !m.acct || m.acct !== mine) {
      if (rec.stand !== 'account') this.d.log('[evani-link] peripherals: refused: that PC isn’t signed in to the same Evani account')
      rec.stand = 'account'
      // It learns why too (our hash only), so its card says so; nothing of its state is taken.
      if (m.reply) await this.sendTo(rec, false)
      // A PC on another account is never lent anything here.
      if (this.newRoute) await this.putPeers(await this.d.client(), [{ id: rec.id, allowed: false }])
      this.d.changed()
      return
    }
    const was = rec.stand
    rec.stand = rec.mismatch || rec.agentOld ? 'old' : 'ok'
    if (wins(m.state, this.state)) {
      const adopted = m.state
      this.state = { ...adopted }
      this.save()
      const ok = await this.apply()
      this.notice = adopted.n === 0 && !adopted.on ? ADOPTED_OFF(rec.name) : changeNotice(adopted.on, rec.name, false)
      this.d.log(`[evani-link] peripherals: ${adopted.on ? 'on' : 'off'} from the other PC (n ${adopted.n})${ok ? '' : ', not confirmed by this PC’s Evani.Link'}`)
      this.d.notify(this.notice)
      // It asked for an answer (a change sent before it had heard from this PC): this PC's state goes back, so its card
      // stops waiting. It takes the answer as a plain state, already in step (nothing changes, no notice).
      if (m.reply) await this.sendTo(rec, false)
      // Every other PC hears of it too.
      for (const other of this.peers.values()) if (other !== rec && other.stand !== 'account' && other.stand !== 'old') await this.sendTo(other, false)
    } else {
      // In step, or this PC's is newer: it gets ours when it asked or is behind.
      if (m.reply || wins(this.state, m.state)) await this.sendTo(rec, false)
      // It just became a PC in step (first heard, or again after Evani.Link started): what is on is granted to it too.
      if (was !== 'ok' && rec.stand === 'ok' && this.state.on && !(await this.apply())) this.failed = 'Allow peripherals is on, but this PC’s Evani.Link didn’t take it yet. Check the link again.'
    }
    this.d.changed()
  }

  // The card's switch. On: only from the owner's click, after the Windows box, never while a pairing is under way.
  // This PC's part (the saved state and its Evani.Link) has SWITCH_LIMIT_MS, the box's time not counted: past it the
  // switch goes back to where it was and says so, and a click still waiting for its turn does nothing. The other PCs'
  // part never holds the click: it goes on in the background (mirror), and the card says "Waiting for <name>…".
  set(on: unknown): Promise<PeripheralsView & { failed: string }> {
    if (typeof on !== 'boolean') return Promise.resolve(this.view())
    const limit = this.d.switchMs ?? SWITCH_LIMIT_MS
    return new Promise((resolve) => {
      let left = limit
      let armedAt = 0
      let timer: ReturnType<typeof setTimeout> | null = null
      let over = false
      const finish = (v: PeripheralsView & { failed: string }) => {
        if (over) return
        over = true
        if (timer) clearTimeout(timer)
        resolve(v)
      }
      const arm = () => {
        if (over) return
        armedAt = Date.now()
        timer = setTimeout(() => finish(this.ranOut(run)), Math.max(0, left))
        ;(timer as { unref?: () => void }).unref?.()
      }
      const run: SwitchRun = {
        on,
        phase: 'queue',
        timedOut: false,
        prev: null,
        pause: () => {
          if (timer) clearTimeout(timer)
          timer = null
          left -= Date.now() - armedAt
        },
        resume: arm
      }
      arm()
      this.serial(() => this.setNow(on, run)).then(finish, (e) => {
        this.d.log(`[evani-link] peripherals: the switch failed (${(e as Error)?.message ?? e})`)
        this.failed = on ? SLOW_ON : SLOW_OFF
        finish(this.view())
      })
    })
  }

  // The click ran out of time (never while the Windows box is up). Before its change: nothing happens any more. During
  // its change: on goes back to the state before (nothing was sent to another PC yet, and this PC's Evani.Link is put
  // back once it answers); off stays off (the safe side) and says it wasn't confirmed.
  private ranOut(run: SwitchRun): PeripheralsView & { failed: string } {
    run.timedOut = true
    this.d.log(
      `[evani-link] peripherals: switching ${run.on ? 'on' : 'off'} ran out of time (${run.phase === 'agent' ? 'this PC’s Evani.Link didn’t answer' : 'waiting for its turn'}, ${this.d.switchMs ?? SWITCH_LIMIT_MS} ms)`
    )
    if (run.phase === 'agent' && run.on && run.prev) {
      this.state = { ...run.prev }
      this.save()
      this.notice = ''
    }
    this.failed = run.on ? SLOW_ON : SLOW_OFF
    this.d.changed()
    return this.view()
  }

  private async setNow(on: boolean, run: SwitchRun): Promise<PeripheralsView & { failed: string }> {
    const t0 = Date.now()
    if (run.timedOut) return this.view() // its time ran out while it waited for its turn: the card already said so
    this.failed = ''
    const c = await this.d.client()
    if (!(await this.load(c))) {
      this.failed = 'Couldn’t check Evani.Link just now. Check the link again.'
      return this.view()
    }
    if (run.timedOut) return this.view()
    const v = this.view()
    let boxMs = 0
    if (on) {
      if (v.why) return (this.failed = v.why), this.view()
      if (this.d.pairing()) return (this.failed = 'Finish linking the new PC first, then switch this on.'), this.view()
      const names = [...this.peers.values()].filter((p) => p.stand === 'ok' || p.stand === 'waiting').map((p) => p.name)
      if (!names.length) return (this.failed = 'Link a PC first.'), this.view()
      let yes = false
      run.phase = 'box'
      run.pause()
      const b0 = Date.now()
      try {
        yes = (await this.d.ask(peripheralsQuestion(names))) === true
      } catch {}
      boxMs = Date.now() - b0
      run.phase = 'queue'
      run.resume()
      if (!yes) {
        this.d.log(`[evani-link] peripherals: not switched on (the Windows box wasn’t answered Yes, ${boxMs} ms)`)
        this.failed = BOX_CLOSED
        return this.view()
      }
      if (this.d.pairing()) return (this.failed = 'Finish linking the new PC first, then switch this on.'), this.view()
      if (run.timedOut) return this.view()
    }
    run.phase = 'agent'
    run.prev = { ...this.state }
    const a0 = Date.now()
    const calls0 = this.calls
    const r = await this.change(on, 'the owner', run)
    run.phase = 'done'
    this.d.log(
      `[evani-link] peripherals: switch ${on ? 'on' : 'off'} timings: before the box ${a0 - t0 - boxMs} ms, Windows box ${boxMs} ms, this PC’s Evani.Link ${Date.now() - a0} ms (${this.calls - calls0} calls)${run.timedOut ? ', past its time limit' : ''}`
    )
    return r
  }

  // A change made on this PC: saved, applied, noticed; then sent to every PC that takes it, in the background.
  private async change(on: boolean, why: string, run?: SwitchRun): Promise<PeripheralsView & { failed: string }> {
    this.state = changed(this.state, on, this.me.id, this.d.now())
    this.save()
    const ok = await this.apply()
    if (run?.timedOut && on) {
      // Its time ran out (ranOut put the state back): this PC's Evani.Link is made to match it again; nothing was sent.
      const back = await this.apply()
      this.d.log(`[evani-link] peripherals: on came too late and was put back${back ? '' : ' (this PC’s Evani.Link didn’t confirm it)'}`)
      this.d.changed()
      return this.view()
    }
    if (run && on && !ok && run.prev) {
      // The owner's switch-on that this PC's Evani.Link didn't take: back to where it was, said plainly; nothing sent.
      this.state = { ...run.prev }
      this.save()
      const back = await this.apply()
      this.failed = NOT_TAKEN
      this.d.log(`[evani-link] peripherals: on wasn’t taken by this PC’s Evani.Link, so it went back${back ? '' : ' (not confirmed either)'}`)
      this.d.changed()
      return this.view()
    }
    const others = [...this.peers.values()].filter((p) => p.stand !== 'account' && p.stand !== 'old')
    this.notice = changeNotice(on, others.map((p) => p.name).join(', '), true)
    this.d.log(`[evani-link] peripherals: ${on ? 'on' : 'off'} on this PC (${why}, n ${this.state.n})${ok ? '' : ', not confirmed by its Evani.Link'}`)
    this.d.notify(this.notice)
    if (!ok && !run?.timedOut) this.failed = on ? 'Allow peripherals is on, but this PC’s Evani.Link didn’t take it yet. Check the link again.' : PARTLY_OFF
    this.mirror(others)
    this.d.changed()
    return this.view()
  }

  // The other PCs' part of a change, in the background and in order (a click never waits for it). A PC not heard from
  // yet is asked to answer; one that doesn't within answerMs is an older Evani.App: it is marked so, and an on that
  // reached no PC in step goes back to off (said under the switch, never silent).
  private mirror(peers: PeerRec[]): void {
    if (!peers.length) return
    const n = this.state.n
    for (const p of peers) p.sending = true
    this.outbox = this.outbox
      .then(async () => {
        for (const p of peers) {
          const asked = p.stand === 'waiting' && p.linked
          const s0 = Date.now()
          await this.sendTo(p, asked)
          p.sending = false
          this.d.log(`[evani-link] peripherals: sent to a linked PC in ${Date.now() - s0} ms${asked ? ', its answer awaited' : ''}`)
          if (asked && !p.problem) {
            p.askedAt = this.d.now()
            const t = setTimeout(() => void this.serial(() => this.noAnswer(p, n)), this.d.answerMs ?? PEER_ANSWER_MS)
            ;(t as { unref?: () => void }).unref?.()
          }
          this.d.changed()
        }
      })
      .catch(() => undefined)
  }

  // The other PCs' part of the last change has been sent (tests; and nothing else waits for it).
  sent(): Promise<unknown> {
    return this.outbox
  }

  // A PC that was sent a change before it had answered, and still hasn't.
  private async noAnswer(rec: PeerRec, n: number): Promise<void> {
    if (this.peers.get(rec.id) !== rec || !rec.askedAt || rec.stand !== 'waiting' || rec.heardAt >= rec.askedAt) return
    rec.askedAt = 0
    rec.stand = 'old'
    this.d.log(`[evani-link] peripherals: a linked PC didn’t answer the change in ${this.d.answerMs ?? PEER_ANSWER_MS} ms: an Evani.App without Allow peripherals`)
    // The switch went on for nobody: back to off, here and (harmlessly) to any PC that took it without saying so.
    const live = [...this.peers.values()].some((p) => p.stand === 'ok' || p.stand === 'waiting')
    if (this.state.on && this.state.n === n && !live) {
      this.state = changed(this.state, false, this.me.id, this.d.now())
      this.save()
      await this.apply()
      this.notice = ''
      this.d.log(`[evani-link] peripherals: off again (no linked PC answered, n ${this.state.n})`)
      await this.sendTo(rec, false)
    }
    // Said under the switch, in place of the longer "different version" line (a later send that goes through clears it).
    rec.problem = didntAnswer(rec.name)
    this.d.changed()
  }

  // A new PC was linked: everything starts off (linkSetupCore.ts newLink), for both PCs.
  async newLink(): Promise<void> {
    await this.serial(async () => {
      if (!(await this.load(await this.d.client()))) return
      if (this.state.on) await this.change(false, 'a new PC was linked')
    })
  }

  // Evani.Link started (it switches screen sharing off at every start): every PC counts as not heard from again, so
  // nothing is lent on start-up alone. Each gets a fresh hello, and what is on is put back for a PC only once it has
  // answered again on the same account (take: a PC that becomes in step while the switch is on).
  async reapply(): Promise<void> {
    await this.serial(async () => {
      for (const rec of this.peers.values()) {
        rec.stand = 'waiting'
        rec.helloAt = 0
        rec.heardAt = 0
      }
      this.newRoute = null
      this.d.changed()
    })
  }

  private async putPeers(c: PairClient | null, peers: { id: string; allowed: boolean }[]): Promise<boolean> {
    if (!c || !peers.length) return true
    try {
      const r = await c.call('PUT', '/v1/peripherals', { peers })
      this.newRoute = true
      this.camera = r?.supports?.camera === true
      this.mic = r?.supports?.mic === true
      const back = new Map<string, boolean>((Array.isArray(r?.peers) ? r.peers : []).map((p: any) => [String(p?.id ?? '').toLowerCase(), p?.allowed === true]))
      return peers.every((p) => back.get(p.id) === p.allowed)
    } catch (e) {
      if ((e as { status?: number })?.status === 404 && (e as { code?: string })?.code === 'not_found') {
        this.newRoute = false
        this.camera = false
        this.mic = false
        return true
      }
      this.d.log(`[evani-link] peripherals: Evani.Link refused the change (${(e as { code?: string })?.code ?? 'error'})`)
      return false
    }
  }

  // This PC's agent made to match the switch. On: every PC in step may use this PC (keyboard, mouse, screen, camera and
  // mic; streams on demand), and this PC's own pointer may move onto them. Off: none may, and this PC's pointer stays.
  // PCs on another account are never let in; an older PC (or one not heard from yet) is left as it was.
  private async apply(): Promise<boolean> {
    // Off stops the other PC's microphone here first, before anything else (it closes at once there too).
    if (!this.state.on) this.d.mic?.stop('')
    const real = await this.d.client()
    if (!real) return false
    // Counted, for the timing line in the log.
    const c: PairClient = { call: (method, route, body) => (this.calls++, real.call(method, route, body)) }
    const on = this.state.on
    const inStep = [...this.peers.values()].filter((p) => p.stand === 'ok')
    const targets = on ? inStep : [...this.peers.values()].filter((p) => p.stand !== 'old')
    let ok = true
    if (this.newRoute !== false) ok = (await this.putPeers(c, targets.map((p) => ({ id: p.id, allowed: on })))) && ok
    try {
      if (!on || inStep.length) {
        const r = await c.call('PUT', '/v1/input', { enabled: on })
        if ((r?.enabled === true) !== on) ok = false
        // The old routes (an agent before 0.6.3), one PC per change as the agent takes them.
        if (this.newRoute === false) {
          for (const p of targets) {
            const s = await c.call('PUT', '/v1/input', { peers: [{ id: p.id, allowed: on }] })
            const got = (Array.isArray(s?.peers) ? s.peers : []).find((x: any) => String(x?.id ?? '').toLowerCase() === p.id)
            if (got && (got.allowed === true) !== on) ok = false
          }
          const sh = await c.call('PUT', '/v1/screen/share', { sharing: on })
          if ((sh?.sharing === true) !== on) ok = false
        }
      }
    } catch (e) {
      this.d.log(`[evani-link] peripherals: changing this PC’s Evani.Link failed (${(e as { code?: string })?.code ?? 'error'})`)
      ok = false
    }
    return ok
  }
}
