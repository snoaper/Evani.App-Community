// Evani.Link built into Evani.App, the part without Electron (src/main/linkAgent.ts wires it in;
// docs/evani-link-built-in.md). Evani.App carries Evani.Link's agent (package.mjs step 3b), starts it, keeps it
// running and stops it on a real Quit:
//
//   - One agent per settings folder: the built-in agent uses Evani.Link's own folder (%LOCALAPPDATA%\Evani.Link),
//     the same one the copy installed by hand uses, so its identity, pairings and settings are simply there (no
//     pairing again), and Evani.Link's own one-agent lock means the two can never run at the same time.
//   - Who runs is read from the agent's heartbeat file (run/agent-heartbeat.json: its process id, version and
//     program path). A fresh beat from a live process is a running agent; its path says whose it is.
//   - Ours runs from a copy at a fixed path outside the install folder, started outside Evani.App's job (detached),
//     so it keeps running while Evani.App restarts or updates, an update never meets a program in use, and a
//     firewall rule for that path lasts through every update.
//   - It is started again when it stops by itself (after 1 s, 5 s, 15 s, 1 min); stopping 5 times within 10
//     minutes is "keeps stopping", tried again every 5 minutes.
//   - The copy installed by hand, found running: when allowed (only the real installed Evani.App, never a test
//     copy), its start at sign-in is switched off (reversibly) and it is asked to stop; its window may start it
//     once or twice more (its own guard), so the take-over tries a few times. Nothing is uninstalled.
//   - Everything here is asynchronous: no synchronous child process, no long work on the main thread.
//   - Switched off, the shared mouse and keyboard go off first (security review finding 2) and what was shared is kept;
//     switched on again, once ours runs, exactly that is put back (the owner's report, 2026-11-18: switching Evani.Link
//     off and on must bring the shared mouse and keyboard back by itself). Only right after his own On click: the click
//     leaves a one-time mark good for about 2 minutes of real time (backWindowMs); start-up alone, a restart of the
//     agent or a note left over never puts anything back, and a note found with no such click goes unused.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { LinkApi } from './liveLinkCore'
import { EMPTY_BUILT_IN_LINK, peerOf, type BuiltInLinkPeer, type BuiltInLinkView, type LinkPublicNetwork } from '../shared/linkAgent'

// The environment every Evani.Link program Evani.App starts gets (its agent, its command line, the firewall helper and
// the copy installed by hand when it is given back): Evani.App's own and Electron's settings are left out, and so is
// every Evani.Link setting (EVANI_LINK_*), above all its test hooks (EVANI_LINK_TEST_PATH counts every internet path
// as home; EVANI_LINK_TEST_BIND, _SCREEN, _DIR …, which Evani.Link compiles into its release builds): a test setting
// left in the user's or a test's environment never reaches the owner's real agent (security review S6,
// .evani/tmp/link-05x-review/FINDINGS.md). A test's own agent is started by its own script, with its own settings
// (scripts/live-link-*.mjs), never through here. Windows names are case-blind, so the check is too.
const NOT_FOR_LINK = /^(ELECTRON_|NODE_OPTIONS$|EVANI_SHELL|EVANI_LINK_)/i
export function linkProgramEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (!NOT_FOR_LINK.test(k)) out[k] = v
  return out
}

// What was shared just before Evani.Link was switched off: "Share keyboard and mouse" on, and the PCs ticked to use
// this one (their Evani.Link device ids), the PCs paired then, "Share what I copy", this PC's Evani.Link identity and
// when. scripts/linkPipe.mjs sharingWas / parseSharingWas make and read it.
export interface SharingWas {
  v: 2
  enabled: boolean
  allowed: string[]
  paired: string[]
  clipboard: boolean
  device: string
  offAt: number
}
export type SharingBackResult = 'done' | 'retry' | 'refused' | 'changed' | 'other-pc'

// A note older than this (or dated in the future) is never put back (security review S2).
export const SHARING_NOTE_MAX_AGE_MS = 30 * 24 * 60 * 60_000

export interface Heartbeat {
  pid: number
  version: string
  started_unix: number
  last_beat_unix: number
  exe: string
  settings_dir: string
}

export const heartbeatFile = (configDir: string): string => path.join(configDir, 'run', 'agent-heartbeat.json')
// Evani.Link's own numbers (link-agent heartbeat.rs): a beat every 5 s, stale after 20 s.
export const STALE_AFTER_S = 20

export function parseHeartbeat(text: string | null): Heartbeat | null {
  if (!text) return null
  try {
    const j = JSON.parse(text)
    const pid = Number(j?.pid)
    if (!Number.isInteger(pid) || pid <= 0 || typeof j?.exe !== 'string') return null
    return { pid, version: String(j.version ?? ''), started_unix: Number(j.started_unix) || 0, last_beat_unix: Number(j.last_beat_unix) || 0, exe: j.exe, settings_dir: String(j.settings_dir ?? '') }
  } catch {
    return null
  }
}

export const beatIsFresh = (hb: Heartbeat, nowMs: number): boolean => Math.floor(nowMs / 1000) - hb.last_beat_unix <= STALE_AFTER_S

export function sameProgram(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false
  const norm = (p: string) => (platform === 'win32' ? path.win32.resolve(p).toLowerCase() : path.posix.resolve(p))
  return norm(a) === norm(b)
}

// The tray program of another Evani.Link copy: evani-link-tray.exe next to its agent (Evani.Link's own rule, link-agent
// tray.rs), never ours (the built-in one ships no tray) and never a bare name.
export function trayBeside(otherExe: string, ourExe: string, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (!otherExe || !p.isAbsolute(otherExe)) return null
  if (sameProgram(p.dirname(otherExe), p.dirname(ourExe), platform)) return null
  return p.join(p.dirname(otherExe), platform === 'win32' ? 'evani-link-tray.exe' : 'evani-link-tray')
}

// What this Evani.App carries (resources/bin/evani-link.json, written by rust-shell/scripts/linkBuild.mjs).
export interface LinkBundle {
  built: boolean
  version: string
  commit: string
  reason: string
}

export function parseBundle(text: string | null): LinkBundle | null {
  if (!text) return null
  try {
    const j = JSON.parse(text)
    return { built: j?.built === true, version: String(j?.version ?? ''), commit: String(j?.commit ?? ''), reason: String(j?.reason ?? '') }
  } catch {
    return null
  }
}

export interface Timing {
  watchMs: number // how often the agent is looked at
  statusMs: number // how often its status (pairings, link) is asked
  startWaitMs: number // how long a new agent has to write its first beat
  stopWaitMs: number // how long an agent asked to stop has to go
  pollMs: number
  backoffMs: number[] // after it stopped by itself: wait this long before starting it again
  failWindowMs: number
  failLimit: number // this many unexpected stops within failWindowMs: "keeps stopping"
  failRetryMs: number
  takeOverTries: number
  networkMs: number // how often this PC's network type and the firewall rule are checked (networkCheck)
  unansweredMs: number // its local API silent this long: the card says it isn't answering
  eventDelayMs: number // after an event on its stream, ask /v1/peers again this soon (several events, one ask)
  backWindowMs: number // after the owner's On click, how long (real time) the shared mouse and keyboard may be put back
}

// The events on Evani.Link's stream that change what the card and the sidebar show (its API.md, GET /v1/events).
const FOLLOWED_EVENTS = new Set(['link_state', 'peer_removed', 'status', 'lagged', 'pairing'])

// The diagnostic log's line for this PC as the sending side (its API.md, GET /v1/screen/share and the `screen_share`
// event): whether it shares, which encoder it uses and, in picture mode, why there is no video, and who watches. The
// numbers of each watch (rate, encode time, drops) are in the watching PC's own log (liveLinkCore.ts linkDiagLine).
export function shareLogLine(share: any): string {
  if (!share || typeof share !== 'object') return ''
  const watchers = Array.isArray(share.watchers) ? share.watchers.map((w: any) => String(w?.name ?? w?.peer?.name ?? '?').slice(0, 60)) : []
  const mode = share.picture_mode ? `picture mode (no video): ${String(typeof share.picture_mode === 'string' ? share.picture_mode : (share.picture_mode?.text ?? share.picture_mode?.reason ?? 'yes')).slice(0, 200)}` : 'video'
  return `[link-screen] this PC ${share.sharing ? 'shares its screen' : 'doesn’t share its screen'}: encoder ${String(share.encoder ?? '?').slice(0, 120)}, ${mode}, quality ${String(share.quality ?? '?').slice(0, 20)}, watched by ${watchers.length ? watchers.join(', ') : 'nobody'}`
}

export const TIMING: Timing = {
  watchMs: 5_000,
  statusMs: 10_000,
  startWaitMs: 20_000,
  stopWaitMs: 10_000,
  pollMs: 250,
  backoffMs: [1_000, 5_000, 15_000, 60_000],
  failWindowMs: 10 * 60_000,
  failLimit: 5,
  failRetryMs: 5 * 60_000,
  takeOverTries: 4,
  networkMs: 2 * 60_000,
  unansweredMs: 30_000,
  eventDelayMs: 250,
  backWindowMs: 2 * 60_000
}

export interface AgentDeps {
  enabled?: boolean // the switch as read at start-up (linkSwitchCore.ts); false: shown off from the first moment
  configDir: string
  bundle(): Promise<LinkBundle | null> // null: this Evani.App carries no Evani.Link at all
  ourExe(): string // the fixed path ours runs from
  copyIsCurrent(): Promise<boolean> // the copy at ourExe() is the one this Evani.App carries
  install(): Promise<void> // copies the carried programs to the fixed path (only while ours isn't running)
  start(): Promise<number> // starts ours, detached; its process id
  stopRequest(pid: number): Promise<void> // asks the agent with this pid to stop (its API, else its stop signal)
  kill(pid: number): void // ours only, when it won't stop when asked
  alive(pid: number): boolean
  readText(file: string): Promise<string | null>
  api(): LinkApi | null
  takeOver: {
    allowed: boolean // only the real installed Evani.App
    disableAutostart(otherExe: string): Promise<string | null> // switches the other copy's start at sign-in off; what it was (for the record)
    // Closes the other copy's tray program (trayBeside: the one next to its agent, found by that exact file, never by
    // name); how many were closed. Its tray starts its agent again when that stops, so it goes too.
    closeTray?(otherExe: string): Promise<number>
  }
  lastError(): Promise<string> // the agent's last error line, in its own words ('' when none)
  // Before ours is stopped because it was switched off: the shared mouse and keyboard off through the agent with this
  // pid (PUT /v1/input: not enabled, no PC allowed; then POST /v1/input/release), so the agent's own settings (the
  // folder a hand-installed copy shares) keep them off. true when the agent did it; with `was`, what was shared just
  // before (scripts/linkPipe.mjs sharingOffKept), kept so switching it on again puts that back.
  inputOff?(pid: number): Promise<boolean | { ok: boolean; was?: SharingWas | null }>
  // Switched on again by the owner's click and ours runs: the shared mouse and keyboard back as they were before the
  // switch went off, through the agent with this pid (scripts/linkPipe.mjs sharingBack). 'retry': not yet. `mine`: the
  // PCs ticked by an earlier try; `check`: asked before each change (the click still good, the gate open).
  inputBack?(pid: number, was: SharingWas, o: { mine: Set<string>; check(): Promise<boolean> }): Promise<SharingBackResult>
  // Where that is kept between the two (Evani.App's own data folder, so it outlives a restart of Evani.App while off).
  // write(null) removes it (or, if it can't, leaves a note that is no note: never one that can be acted on).
  sharingNote?: { read(): Promise<SharingWas | null>; write(was: SharingWas | null): Promise<void> }
  // May sharing be switched on now? No pairing under way or being started (security review S3), and the one-time
  // "Same network only" settled (S5). Not ok: tried again at the next look while the click is still good.
  restoreGate?(): Promise<{ ok: boolean; why?: string }>
  // Windows only: the current network when Windows has it marked Public, with whether a firewall rule lets ours in there;
  // null when it isn't Public; undefined when it couldn't be read (the last answer stays).
  network?(): Promise<LinkPublicNetwork | null | undefined>
  log(line: string): void
  changed(): void
  now(): number
  timing?: Partial<Timing>
}

// The PowerShell step's answer (src/main/linkAgent.ts NETWORK_CHECK) as the card's note: null when no network of this PC is
// marked Public, undefined when the answer can't be read. A rule's profiles as Windows writes them ("Domain, Private",
// "Any", "Public"): covered when one of them includes Public.
export function parseNetworkCheck(out: string): LinkPublicNetwork | null | undefined {
  const line = String(out ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .pop()
  if (!line) return undefined
  try {
    const j = JSON.parse(line)
    if (j?.public !== true) return j?.public === false ? null : undefined
    const profiles: string[] = (Array.isArray(j.profiles) ? j.profiles : [j.profiles]).filter((x: unknown) => typeof x === 'string')
    return { name: String(j.name ?? '').slice(0, 120), covered: profiles.some((p) => /\b(any|public)\b/i.test(p)), ...(j.wifi === true ? { wifi: true } : {}) }
  } catch {
    return undefined
  }
}

// Evani.Link 0.5.3+: the network types Windows has now and those its rules cover ("Public", "Private", "Domain"); left out
// on older agents, and when it doesn't know.
export function networkTypes(fw: any): { active?: string[]; covered?: string[] } {
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 20)).slice(0, 3) : undefined)
  const active = list(fw?.active_networks)
  const covered = list(fw?.covered_networks)
  return { ...(active ? { active } : {}), ...(covered ? { covered } : {}) }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.())


export class LinkAgentSupervisor {
  private d: AgentDeps
  private t: Timing
  private v: BuiltInLinkView = { ...EMPTY_BUILT_IN_LINK }
  private ourPid: number | null = null
  private stopping = new Set<number>() // pids we asked to stop on purpose
  private busy: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stops: number[] = [] // when ours stopped by itself
  private takeOvers: number[] = []
  private nextStartAt = 0
  private lastStatusAt = 0
  private lastNetworkAt = 0
  private silentSince = 0 // when its API first didn't answer, since the last answer (0: it answers)
  private linkedAt = new Map<string, number>() // peer name -> when Evani.App last saw it linked
  private events: { close(): void } | null = null // its /v1/events stream while ours runs (follow)
  private shareSaid = '' // the last sending-side line in the log (shareLogLine)
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private enabled = true
  // The owner's On click: a one-time mark, good for one put-back until `until` (real time, from the click).
  private armed: { mark: string; at: number; until: number } | null = null
  private noteMayExist = true // a note may be in the data folder (unknown at start)
  private mine = new Set<string>() // PCs a put-back ticked that its undo couldn't untick yet
  private restoring = false
  private gateSaid = ''
  private noteOps: Promise<unknown> = Promise.resolve()

  constructor(deps: AgentDeps) {
    this.d = deps
    this.t = { ...TIMING, ...(deps.timing ?? {}) }
    if (deps.enabled === false) {
      this.enabled = false
      this.v = { ...this.v, run: 'off' }
    }
  }

  view(): BuiltInLinkView {
    return { ...this.v, peers: [...this.v.peers], enabled: this.enabled }
  }

  pid(): number | null {
    return this.ourPid
  }

  private set(patch: Partial<BuiltInLinkView>): void {
    if (patch.run && patch.run !== 'running') this.unfollow()
    const before = JSON.stringify(this.v)
    this.v = { ...this.v, ...patch }
    if (JSON.stringify(this.v) !== before) this.d.changed()
  }

  // Starts watching (and starts the agent when needed). Returns once the first look is done.
  async begin(enabled = true): Promise<void> {
    this.enabled = enabled
    this.closed = false
    await this.look()
    this.schedule()
  }

  private schedule(): void {
    if (this.closed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.look().finally(() => this.schedule())
    }, this.t.watchMs)
    this.timer.unref?.()
  }

  // One look, never two at once.
  look(): Promise<void> {
    if (this.busy) return this.busy
    this.busy = this.lookOnce()
      .catch((e) => this.d.log(`[evani-link] ${(e as Error).message}`))
      .finally(() => {
        this.busy = null
      })
    return this.busy
  }

  private async holder(): Promise<Heartbeat | null> {
    const hb = parseHeartbeat(await this.d.readText(heartbeatFile(this.d.configDir)))
    if (!hb || !beatIsFresh(hb, this.d.now()) || !this.d.alive(hb.pid)) return null
    return hb
  }

  private ours(hb: Heartbeat): boolean {
    return sameProgram(hb.exe, this.d.ourExe()) || hb.pid === this.ourPid
  }

  private async lookOnce(): Promise<void> {
    if (this.closed) return
    await this.backLook()
    const bundle = await this.d.bundle()
    this.set({ version: bundle?.version ?? '' })
    const hb = await this.holder()

    if (!this.enabled) {
      // Switched off: sharing goes off, then ours stops (the copy installed by hand, if the owner starts it, is left
      // alone, and starts with sharing off).
      if (hb && this.ours(hb)) {
        await this.sharingOff(hb.pid)
        await this.stopPid(hb.pid, true)
      }
      this.ourPid = null
      // Another copy holding the folder (the one installed by hand) is never stopped or changed here; the card says it
      // runs instead of a plain "off" (handCopyRunning).
      const other = !!hb && !this.ours(hb)
      this.set({ run: 'off', reason: '', runningVersion: other ? hb.version : '', peers: [], firewall: null, handCopyRunning: other ? true : undefined })
      return
    }
    if (!bundle || !bundle.built) {
      this.set({ run: 'not-built', reason: bundle?.reason || 'This version of Evani.App doesn’t carry Evani.Link.', runningVersion: hb?.version ?? '' })
      return
    }

    if (hb && this.ours(hb)) {
      // Ours runs (perhaps since before a restart of Evani.App). A newer one carried now: swap it.
      if (!(await this.d.copyIsCurrent())) {
        this.d.log(`[evani-link] a newer Evani.Link (${bundle.version}) is carried: restarting the agent on it`)
        await this.stopPid(hb.pid, true)
        return this.startOurs()
      }
      this.ourPid = hb.pid
      if (this.v.run !== 'running') this.set({ run: 'running', reason: '', runningVersion: hb.version })
      await this.status()
      await this.sharingBack(hb.pid)
      return
    }

    if (hb) {
      // Another copy holds the folder: the one installed by hand.
      if (!this.d.takeOver.allowed) {
        this.set({ run: 'other-copy', reason: 'Evani.App’s own Evani.Link waits until it stops.', runningVersion: hb.version, peers: [], firewall: null })
        return
      }
      const now = this.d.now()
      this.takeOvers = this.takeOvers.filter((x) => now - x < 60 * 60_000)
      if (this.takeOvers.length >= 3) {
        this.set({ run: 'other-copy', reason: 'The Evani.Link installed by hand keeps starting again (its own window may be restarting it). Close it from its tray icon; Evani.App then starts its own.', runningVersion: hb.version })
        return
      }
      this.takeOvers.push(now)
      return this.takeOverFrom(hb)
    }

    // Nobody runs.
    if (this.ourPid !== null && !this.stopping.has(this.ourPid)) {
      // Ours stopped by itself.
      const reason = await this.d.lastError()
      this.d.log(`[evani-link] the agent (process ${this.ourPid}) stopped by itself${reason ? `: ${reason}` : ''}`)
      this.ourPid = null
      const now = this.d.now()
      this.stops = [...this.stops.filter((x) => now - x < this.t.failWindowMs), now]
      const n = this.stops.length
      if (n >= this.t.failLimit) {
        this.nextStartAt = now + this.t.failRetryMs
        this.set({ run: 'failing', reason: reason ? `Its last words: “${reason}”. Evani.App tries again every few minutes.` : 'Evani.App tries again every few minutes.', runningVersion: '', restarts: this.v.restarts + 1 })
      } else {
        this.nextStartAt = now + this.t.backoffMs[Math.min(n - 1, this.t.backoffMs.length - 1)]
        this.set({ run: 'restarting', reason: reason ? `Its last words: “${reason}”` : '', runningVersion: '', restarts: this.v.restarts + 1 })
      }
    }
    if (this.d.now() < this.nextStartAt) return
    return this.startOurs()
  }

  private async takeOverFrom(hb: Heartbeat): Promise<void> {
    this.d.log(`[evani-link] the Evani.Link installed by hand (${hb.exe}, ${hb.version}, process ${hb.pid}) runs: taking over`)
    this.set({ run: 'starting', reason: '' })
    let from = ''
    try {
      from = (await this.d.takeOver.disableAutostart(hb.exe)) ?? ''
    } catch (e) {
      this.d.log(`[evani-link] its start at sign-in couldn't be switched off: ${(e as Error).message}`)
    }
    let other: Heartbeat | null = hb
    for (let i = 0; i < this.t.takeOverTries && other && !this.ours(other); i++) {
      await this.stopPid(other.pid, false)
      // Its tray would start it again (and a tray left running is a stray program): it goes too.
      await this.closeTrayOf(other.exe)
      if (this.d.alive(other.pid)) break
      await this.startOurs()
      other = await this.holder()
    }
    const now = await this.holder()
    // Once more: a tray its agent started again before it stopped.
    if (now && this.ours(now)) await this.closeTrayOf(hb.exe)
    if (now && this.ours(now)) {
      this.set({ tookOver: { at: this.d.now(), from: from || hb.exe } })
      this.d.log(`[evani-link] took over from the Evani.Link installed by hand`)
    } else if (now) {
      this.set({ run: 'other-copy', reason: 'The Evani.Link installed by hand didn’t stop when asked. Close it from its tray icon; Evani.App then starts its own.', runningVersion: now.version })
    }
  }

  private async closeTrayOf(otherExe: string): Promise<void> {
    if (!this.d.takeOver.closeTray) return
    try {
      const n = await this.d.takeOver.closeTray(otherExe)
      if (n) this.d.log(`[evani-link] closed the tray program of the Evani.Link installed by hand`)
    } catch (e) {
      this.d.log(`[evani-link] its tray program couldn't be closed: ${(e as Error).message}`)
    }
  }

  private async startOurs(): Promise<void> {
    this.set({ run: this.v.run === 'restarting' || this.v.run === 'failing' ? this.v.run : 'starting' })
    try {
      if (!(await this.d.copyIsCurrent())) await this.d.install()
    } catch (e) {
      this.set({ run: 'failing', reason: `Evani.App couldn’t put Evani.Link in place: ${(e as Error).message}` })
      this.nextStartAt = this.d.now() + this.t.failRetryMs
      return
    }
    let pid: number
    try {
      pid = await this.d.start()
    } catch (e) {
      this.set({ run: 'failing', reason: `Evani.Link couldn’t be started: ${(e as Error).message}` })
      this.nextStartAt = this.d.now() + this.t.failRetryMs
      return
    }
    this.ourPid = pid
    this.d.log(`[evani-link] started the agent (process ${pid})`)
    const end = this.d.now() + this.t.startWaitMs
    while (this.d.now() < end) {
      await sleep(this.t.pollMs)
      const hb = await this.holder()
      if (hb && hb.pid === pid) {
        this.set({ run: 'running', reason: '', runningVersion: hb.version })
        await this.status(true)
        await this.sharingBack(pid)
        return
      }
      if (!this.d.alive(pid)) {
        // It ended at once: another agent holds the folder (it says so in its log), or it failed.
        if (hb && !this.ours(hb)) return // the caller decides (take-over)
        return // the next look counts it as a stop and starts it again
      }
    }
    // Alive but no beat yet: leave it; the next look sees it.
  }

  // Asks an agent to stop and waits for it; ours is stopped for sure (killed when it won't go).
  private async stopPid(pid: number, ours: boolean): Promise<void> {
    if (ours) this.stopping.add(pid)
    try {
      await this.d.stopRequest(pid)
    } catch (e) {
      this.d.log(`[evani-link] asking process ${pid} to stop: ${(e as Error).message}`)
    }
    const end = this.d.now() + this.t.stopWaitMs
    while (this.d.alive(pid) && this.d.now() < end) await sleep(this.t.pollMs)
    if (ours && this.d.alive(pid)) {
      this.d.log(`[evani-link] the agent (process ${pid}) didn't stop when asked: ending it`)
      this.d.kill(pid)
    }
    if (pid === this.ourPid) this.ourPid = null
  }

  // Its pairings and link, from its own status (a cheap local call, every statusMs).
  // `network`: look at the network type too (not for events: that check runs a PowerShell step).
  private async status(now = false, network = now): Promise<void> {
    if (!now && this.d.now() - this.lastStatusAt < this.t.statusMs) return
    this.lastStatusAt = this.d.now()
    const api = this.d.api()
    if (!api) return
    try {
      const [st, peers] = await Promise.all([api.get('/v1/status'), api.get('/v1/peers')])
      const fw = st?.firewall ? { state: String(st.firewall.state ?? ''), text: String(st.firewall.text ?? ''), fix: !!st.firewall.fix_available, ...networkTypes(st.firewall) } : null
      const ours = String(st?.agent_version ?? this.v.runningVersion)
      this.silentSince = 0
      const list = Array.isArray(peers?.peers) ? peers.peers.map((p: unknown) => this.noteLinked(peerOf(p, ours))) : []
      this.set({ device: String(st?.device?.name ?? ''), runningVersion: ours, firewall: fw, peers: list, unanswered: undefined })
      this.follow(api)
    } catch {
      // Still starting its API, or busy: the next look asks again. Silent for long: the card stops claiming the last
      // state it gave (a "linked" that may no longer be true).
      if (!this.silentSince) this.silentSince = this.d.now()
      else if (this.d.now() - this.silentSince >= this.t.unansweredMs && this.v.run === 'running') this.set({ unanswered: true })
    }
    await this.networkLook(network)
  }

  // Evani.Link's own event stream (its API.md, GET /v1/events): a link that drops or comes back, a peer removed, a
  // status change or missed events make Evani.App ask /v1/peers again at once, so the sidebar and the card show a drop
  // within about a second instead of at the next look. One stream at a time; when it closes, the next look opens it again.
  private follow(api: LinkApi): void {
    if (this.events || this.closed || this.v.run !== 'running' || typeof api.events !== 'function') return
    try {
      const s = api.events(
        (e) => {
          if (e?.type === 'screen_share') {
            const line = shareLogLine(e.share)
            if (line && line !== this.shareSaid) this.d.log((this.shareSaid = line))
            return
          }
          if (!e || !FOLLOWED_EVENTS.has(String(e.type))) return
          if (this.eventTimer) return
          this.eventTimer = setTimeout(() => {
            this.eventTimer = null
            if (!this.closed && this.v.run === 'running') void this.status(true, false)
          }, this.t.eventDelayMs)
          this.eventTimer.unref?.()
        },
        () => {
          if (this.events === s) this.events = null
        }
      )
      this.events = s
    } catch {
      this.events = null
    }
  }

  private unfollow(): void {
    const s = this.events
    this.events = null
    if (this.eventTimer) clearTimeout(this.eventTimer)
    this.eventTimer = null
    try {
      s?.close()
    } catch {
      // already closed
    }
  }

  // Watching it, for tests and the main side: the event stream is open.
  following(): boolean {
    return !!this.events
  }

  // When each peer was last seen linked: Evani.App's own note while it watches (Evani.Link's last_seen_unix before that).
  private noteLinked(p: BuiltInLinkPeer): BuiltInLinkPeer {
    if (p.linked) {
      if (!this.linkedAt.has(p.name)) this.linkedAt.set(p.name, p.linkedAt ?? this.d.now())
    } else if (this.linkedAt.has(p.name)) {
      // it was linked until now: that is when it was last linked
      this.linkedAt.set(p.name, Math.max(this.linkedAt.get(p.name) ?? 0, p.linkedAt ?? 0))
    }
    const at = this.linkedAt.get(p.name) ?? p.linkedAt
    return at ? { ...p, linkedAt: at } : p
  }

  // This PC's network type and the firewall rule (Windows: a Public network blocks the other PC unless a rule covers
  // Public too). Not often: it runs a small hidden PowerShell step.
  private async networkLook(now = false): Promise<void> {
    if (!this.d.network || this.v.run !== 'running') return
    if (!now && this.lastNetworkAt && this.d.now() - this.lastNetworkAt < this.t.networkMs) return
    this.lastNetworkAt = this.d.now()
    let n: LinkPublicNetwork | null | undefined
    try {
      n = await this.d.network()
    } catch {
      n = undefined
    }
    if (n === undefined) return
    this.set({ publicNetwork: n ?? undefined })
  }

  // After the owner changed something (the firewall buttons, or he says he switched the network to Private): look now.
  async recheck(): Promise<void> {
    this.lastStatusAt = 0
    this.lastNetworkAt = 0
    if (this.v.run === 'running') await this.status(true)
  }

  // The shared mouse and keyboard off through ours, before it stops. Not reached: said on the card (sharingOff).
  // What was shared is noted first, so switching on again can put it back (sharingBack).
  private async sharingOff(pid: number): Promise<void> {
    if (!this.d.inputOff) return
    let ok = false
    let was: SharingWas | null = null
    try {
      const r = await this.d.inputOff(pid)
      ok = r === true || (typeof r === 'object' && r?.ok === true)
      was = typeof r === 'object' && r?.was ? r.was : null
    } catch {
      ok = false
    }
    this.d.log(ok ? '[evani-link] switched off: the shared mouse and keyboard went off first' : '[evani-link] switched off, but the shared mouse and keyboard couldn’t be switched off first (the agent didn’t answer)')
    this.set({ sharingOff: ok ? undefined : 'failed' })
    // Not switched off: it stays as it was in the agent's settings, so there is nothing to put back.
    if (ok) await this.note(was)
  }

  // Note operations one after another (the switch, the looks and an unlink can each change it).
  private noteDo<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.noteOps.then(fn, fn)
    this.noteOps = run.catch(() => {})
    return run
  }

  private async readNote(): Promise<SharingWas | null> {
    if (!this.d.sharingNote) return null
    try {
      return (await this.d.sharingNote.read()) ?? null
    } catch {
      return null
    }
  }

  // The note goes. `why`: logged when there was one.
  private async dropNote(why = ''): Promise<void> {
    const sn = this.d.sharingNote
    if (!sn) return
    await this.noteDo(async () => {
      const had = why ? await this.readNote() : null
      try {
        await sn.write(null)
        this.noteMayExist = false
      } catch (e) {
        this.d.log(`[evani-link] the note of what was shared couldn't be removed: ${(e as Error).message}`)
      }
      if (had && why) this.d.log(why)
    })
  }

  // A new note when something was shared. Nothing shared: a note still waiting to be put back (the agent didn't answer
  // in time) stays, since the agent shows sharing off only because it wasn't put back yet; otherwise there is none.
  private async note(was: SharingWas | null): Promise<void> {
    const sn = this.d.sharingNote
    if (!sn) return
    if (!was) {
      if (await this.readNote()) return
      return this.dropNote()
    }
    await this.noteDo(async () => {
      try {
        await sn.write(was)
        this.noteMayExist = true
      } catch (e) {
        this.d.log(`[evani-link] what was shared couldn't be noted for switching on again: ${(e as Error).message}`)
      }
    })
  }

  // Every look, whatever state ours is in (running, another copy, failing, not built): the owner's click is good for
  // backWindowMs of real time only; once that has passed, the note goes unused. Switched on with no click this run
  // (start-up with the switch on, a switch record that was lost, a restart of the agent), a note found goes unused too.
  // Switched off, it stays for the owner's next On click.
  private async backLook(): Promise<void> {
    if (!this.d.sharingNote) return
    const a = this.armed
    if (a) {
      const now = this.d.now()
      if (now >= a.at && now < a.until) return
      this.armed = null
      return this.dropNote('[evani-link] switched on, but the shared mouse and keyboard couldn’t be put back within about 2 minutes (they can be ticked in Evani.Link’s Keyboard & mouse tab)')
    }
    if (this.enabled && (this.noteMayExist || (await this.readNote()))) await this.dropNote('[evani-link] an old note of what was shared was found with no On click just before it: not used, removed')
  }

  // The owner's click, still good now (the same mark, not yet used, inside its 2 minutes) and the switch on.
  private clickGood(mark: string): boolean {
    const a = this.armed
    const now = this.d.now()
    return !!a && a.mark === mark && this.enabled && !this.closed && now >= a.at && now < a.until
  }

  private async gateOpen(): Promise<boolean> {
    if (!this.d.restoreGate) return true
    let g: { ok: boolean; why?: string }
    try {
      g = await this.d.restoreGate()
    } catch {
      g = { ok: false, why: 'the check couldn’t be made' }
    }
    if (g.ok === true) return true
    const why = g.why || 'not yet'
    if (why !== this.gateSaid) {
      this.gateSaid = why
      this.d.log(`[evani-link] the shared mouse and keyboard wait to be put back: ${why}`)
    }
    return false
  }

  // Switched on again by the owner's click and ours runs: the shared mouse and keyboard back as before the switch went
  // off, then the note goes. Only with the click's mark, once (any answer but 'retry' uses it up), within its 2 minutes;
  // only a note of this PC's Evani.Link, not older than SHARING_NOTE_MAX_AGE_MS; only while no pairing is under way and
  // "Same network only" has been settled; never over a change the owner made himself (scripts/linkPipe.mjs sharingBack).
  private async sharingBack(pid: number): Promise<void> {
    const a = this.armed
    if (!a || !this.d.inputBack || !this.d.sharingNote || !this.clickGood(a.mark)) return
    const was = await this.readNote()
    if (!was) {
      // Nothing to put back: the click's mark is used up.
      this.armed = null
      return
    }
    const now = this.d.now()
    if (was.offAt > now + 60_000 || now - was.offAt > SHARING_NOTE_MAX_AGE_MS) {
      this.armed = null
      return this.dropNote('[evani-link] the note of what was shared was too old (or dated ahead): not used, removed')
    }
    let r: SharingBackResult
    this.restoring = true
    try {
      if (!(await this.gateOpen())) return
      r = await this.d.inputBack(pid, was, { mine: this.mine, check: async () => this.clickGood(a.mark) && (await this.gateOpen()) })
    } catch {
      r = 'retry'
    } finally {
      this.restoring = false
    }
    if (r === 'retry') return
    if (this.armed?.mark === a.mark) this.armed = null
    this.gateSaid = ''
    await this.dropNote(
      r === 'done'
        ? '[evani-link] switched on again: the shared mouse and keyboard are back as they were'
        : r === 'refused'
          ? '[evani-link] switched on again, but Evani.Link didn’t take the shared mouse and keyboard back (they can be ticked in its Keyboard & mouse tab)'
          : r === 'changed'
            ? '[evani-link] switched on again: the shared mouse and keyboard were changed by hand while it was off, so they stay as they are'
            : '[evani-link] switched on again: the note of what was shared was for another Evani.Link on this PC, so nothing was put back'
    )
  }

  // A put-back is under way (from its gate check to its last change): no pairing starts meanwhile (linkPair.ts setupBusy)
  // (security review S3, as the setup card's switch-ons).
  restoringNow(): boolean {
    return this.restoring
  }

  // A PC unlinked in Evani.App (security review S4): it leaves the note, so it is never ticked again for it.
  async forgetPeer(id: string): Promise<void> {
    const key = String(id ?? '').toLowerCase()
    this.mine.delete(key)
    const sn = this.d.sharingNote
    if (!sn || !key) return
    await this.noteDo(async () => {
      const was = await this.readNote()
      if (!was || (!was.allowed.includes(key) && !was.paired.includes(key))) return
      const next: SharingWas = { ...was, allowed: was.allowed.filter((x) => x !== key), paired: was.paired.filter((x) => x !== key) }
      try {
        if (!next.enabled && !next.allowed.length) {
          await sn.write(null)
          this.noteMayExist = false
        } else await sn.write(next)
        this.d.log('[evani-link] an unlinked PC left the note of what was shared')
      } catch (e) {
        this.d.log(`[evani-link] an unlinked PC couldn't be taken off the note of what was shared: ${(e as Error).message}`)
      }
    })
  }

  // The owner's switch. On: his click leaves a one-time mark, good for about 2 minutes of real time, so that once ours
  // runs the shared mouse and keyboard come back as they were (sharingBack). Off: any such mark goes.
  async setEnabled(on: boolean): Promise<void> {
    if (on) {
      const now = this.d.now()
      this.armed = { mark: randomBytes(16).toString('hex'), at: now, until: now + this.t.backWindowMs }
      this.gateSaid = ''
      this.set({ sharingOff: undefined, handCopyRunning: undefined })
    } else this.armed = null
    this.enabled = on
    this.nextStartAt = 0
    this.stops = []
    // A look already under way may have read the switch before this click: let it end, then look again, so the click
    // has been acted on (sharing off and noted, or ours started) by the time this returns, not only at a later look.
    if (this.busy) await this.busy
    await this.look()
  }

  // Evani.App is about to restart or update: ours keeps running, and watching stops.
  leaveRunning(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.unfollow()
  }

  // A real Quit: watching stops and ours is asked to stop. Returns at once (the request is sent detached).
  stopForQuit(sendStop: (pid: number) => void): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.unfollow()
    const pid = this.ourPid
    if (pid && this.d.alive(pid)) {
      this.stopping.add(pid)
      sendStop(pid)
    }
  }
}
