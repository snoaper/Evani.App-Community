// "Allow peripherals": the Evani.Link card's one switch for everything one PC lends the other (the owner, 19 Nov 2026:
// "one button toggle that says allow peripherals … the keyboard, the mouse, the microphone, the camera, basically any
// peripheral that is on one PC to be used on the other. And the connection goes both ways. So if I enable it on one PC,
// I'm enabling on the other PC as well"). Pure: no Electron, no React (tests/linkPeripherals.test.mjs). The main process
// runs it (src/main/linkPeripheralsCore.ts) and mirrors it to the other PC over Evani.Link's app messages, on its own
// channel, the way "Sync with…" uses "evani.sync" (src/main/syncLinkCore.ts makeSyncLink).
//
// The state is { on, n, by, at }: n only goes up; a change is applied on this PC first, then sent. Both PCs send their
// state whenever they see each other again, and the higher n wins (then the later time; a full tie: off, the safe side).
// Only a PC signed in to the same Evani account takes it (the hash both send, never the account id). A message can say
// on or off and nothing else: it can't unlink, switch Evani.Link off or change the release keys (Ctrl+Alt+Esc).

export const PERIPHERALS_CHANNEL = 'evani.peripherals'
export const PERIPHERALS_VERSION = 1

export interface PeripheralsState {
  on: boolean
  n: number // goes up by one on every change, on either PC
  by: string // the device id of the PC that made the change ('' for the first state, from the old switches)
  at: number // when (ms)
}

export const OFF_STATE: PeripheralsState = { on: false, n: 0, by: '', at: 0 }

const PC_ID = /^[0-9a-f]{64}$/
const HASH = /^[0-9a-f]{32}$/

export function stateOf(x: unknown): PeripheralsState | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null
  const s = x as Record<string, unknown>
  if (typeof s.on !== 'boolean' || !Number.isSafeInteger(s.n) || (s.n as number) < 0) return null
  const by = typeof s.by === 'string' ? s.by.toLowerCase() : ''
  const at = Number.isSafeInteger(s.at) && (s.at as number) >= 0 ? (s.at as number) : 0
  return { on: s.on, n: s.n as number, by: by && PC_ID.test(by) ? by : '', at }
}

// Does `b` win over `a`? The higher n; then the later time; then off (the safe side); then the larger device id, so
// both PCs always pick the same one.
export function wins(b: PeripheralsState, a: PeripheralsState): boolean {
  if (b.n !== a.n) return b.n > a.n
  if (b.at !== a.at) return b.at > a.at
  if (b.on !== a.on) return !b.on
  return b.by > a.by
}

// The next state after a change on this PC: n one above the highest either PC has seen.
export const changed = (cur: PeripheralsState, on: boolean, me: string, now: number): PeripheralsState => ({ on, n: cur.n + 1, by: me, at: Math.max(now, cur.at) })

// ---- The message (one kind; every field checked; anything else dropped) ----

export interface PeripheralsMessage {
  k: 'peripherals'
  v: number // this message's version (PERIPHERALS_VERSION)
  state: PeripheralsState
  acct: string // a hash of the Evani account this PC is signed in to ('' when it isn't)
  name: string // this PC's name, for the other PC's notice
  reply: boolean // "send me yours": a hello, sent when the PCs see each other again
}

export function messageBody(m: Omit<PeripheralsMessage, 'k' | 'v'>): string {
  return JSON.stringify({ k: 'peripherals', v: PERIPHERALS_VERSION, state: m.state, acct: m.acct, name: m.name.slice(0, 80), reply: m.reply })
}

export function parseMessage(body: unknown): PeripheralsMessage | null {
  if (typeof body !== 'string' || body.length > 4096) return null
  let j: any
  try {
    j = JSON.parse(body)
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || j.k !== 'peripherals' || !Number.isSafeInteger(j.v) || j.v < 1) return null
  const state = stateOf(j.state)
  if (!state) return null
  const acct = typeof j.acct === 'string' && HASH.test(j.acct) ? j.acct : ''
  return { k: 'peripherals', v: j.v, state, acct, name: plainName(j.name), reply: j.reply === true }
}

export const plainName = (x: unknown): string =>
  typeof x === 'string'
    ? x
        .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
        .trim()
        .slice(0, 80)
    : ''

// ---- How each linked PC stands with the switch ----

// ok: same account, it answered, and it has it; old: it never answered on this channel (an Evani.App without the
// switch) or its Evani.Link is another version; account: it is signed in to another Evani account, or one of the two
// isn't signed in; waiting: not heard from yet (offline, or just linked); none: no PC is linked.
export type PeerStand = 'ok' | 'old' | 'account' | 'waiting'

export interface PeripheralsPeer {
  name: string
  stand: PeerStand
  pending?: boolean // a change is on its way to it, or its answer is awaited (the card says "Waiting for <name>…")
  problem?: string // the last change couldn't reach it, or it never answered: said in plain words under the switch
}

// What the card is shown (part of LinkSetupView: never a device id or an account hash).
export interface PeripheralsView {
  on: boolean // the switch as this PC holds it
  peers: PeripheralsPeer[]
  camera: boolean // the agent can lend the camera (it says so: GET /v1/peripherals supports.camera)
  mic: boolean // ... and the microphone
  notice: string // the last change, naming the other PC ('' when none)
  why: string // why it can't be switched on now ('' when it can)
  // Evani.Link 0.6.4 (its API.md 10 and 12), only while the switch is on:
  cameraSetup?: string // the one-time camera setup's line, when it is needed here and a PC lends its camera ('' when not)
  micFrom?: string // the PC whose microphone can be heard here ('' when none lends it)
  listening?: boolean // Evani.App plays that microphone now (the owner's Listen)
  micLine?: string // a plain line about listening ('' when none)
}

export const EMPTY_PERIPHERALS: PeripheralsView = { on: false, peers: [], camera: false, mic: false, notice: '', why: '', cameraSetup: '', micFrom: '', listening: false, micLine: '' }

// The microphone (Evani.Link 0.6.4): heard in Evani.App only on the owner's own Listen, never by itself (both PCs playing
// each other would howl, and the other PC's microphone opens only while someone listens).
export const listenLabel = (name: string): string => `Listen to ${name}’s microphone here`
export const stopListenLabel = 'Stop listening'
// The camera's one-time setup on this PC (Windows' own administrator OK, on the owner's click).
export const CAMERA_SETUP_BUTTON = 'Set up the camera'
export const CAMERA_SETUP_DONE = 'The camera is set up on this PC: call apps show the other PC’s camera.'
export const CAMERA_SETUP_REFUSED = 'The camera wasn’t set up: Windows’ administrator OK wasn’t given.'

// ---- The card's words ----

export const PERIPHERALS_LABEL = 'Allow peripherals'
export const PERIPHERALS_LINE = 'Both PCs can use each other’s keyboard, mouse and other devices.'
export const PERIPHERALS_WHAT = 'Allow peripherals'
export const RELEASE_LINE = 'Ctrl+Alt+Esc always takes this PC’s mouse and keyboard back.'

// The existing "same version" notice (shared/linkSetup.ts otherScreenLine, setupStatus), for a PC on an older Evani.App.
export const needsSameVersion = (name: string): string => `${name} has a different Evani.App version, so Allow peripherals can’t switch on there. Update Evani.App on both PCs and keep it open.`
// Mirroring needs Evani.Link's app messages (Evani Plus), and a link that carries them; said, never silent.
export const cantReach = (name: string, why: string): string => `Couldn’t tell ${name} (${why}). It is told when the link is back.`
// A switch-off this PC could only partly make (its agent didn't answer): said at once, never shown as done.
export const PARTLY_OFF = 'Allow peripherals is off, but this PC’s Evani.Link didn’t confirm it. Check the link again.'
export const ADOPTED_OFF = (name: string): string => `Allow peripherals is off for this PC and ${name || 'your other PC'} until you switch it on.`
export const otherAccount = (name: string): string => `${name} isn’t signed in to the same Evani account as this PC. Allow peripherals works only between PCs on the same account.`
export const NOT_SIGNED_IN = 'Sign in to your Evani account on both PCs first. Allow peripherals works only between PCs on the same account.'
export const waitingFor = (name: string): string => `Waiting for ${name} to answer. It switches on there as soon as it does.`
// The peer part of a change, while it is on its way or its answer is awaited (the switch here has already changed).
export const waitingForPeer = (name: string): string => `Waiting for ${name}…`

// ---- The switch while it works, and when it can't finish (owner, 19 Nov 2026: "it was very slow and didn't indicate
// to me it was doing anything"; the change itself should happen "within 5 seconds") ----

// This PC's own part of a change (its Evani.Link) may take this long, the Windows box's time not counted; then the
// switch goes back to where it was and says so. The other PC's part goes on in the background.
export const SWITCH_LIMIT_MS = 15_000
// A linked PC that hasn't answered yet is given this long to answer a change; then it counts as an older Evani.App.
export const PEER_ANSWER_MS = 15_000
export const turningWords = (on: boolean): string => (on ? 'Turning on…' : 'Turning off…')
// The Windows box closed without its Yes.
export const BOX_CLOSED = 'Not switched on: the Windows box was closed without Yes.'
// This PC's Evani.Link didn't answer within SWITCH_LIMIT_MS (on: the switch went back to off).
export const SLOW_ON = 'Not switched on: this PC’s Evani.Link didn’t answer in time. Check the link again, then try once more.'
// This PC's Evani.Link refused the switch-on (the switch went back to off).
export const NOT_TAKEN = 'Not switched on: this PC’s Evani.Link didn’t take it. Check the link again, then try once more.'
export const SLOW_OFF = 'Allow peripherals is off, but this PC’s Evani.Link didn’t confirm it in time. Check the link again.'
// A linked PC that never answered a change: an Evani.App without the switch (the switch here went back to off).
export const didntAnswer = (name: string): string => `${name} didn’t answer: it needs the latest Evani.App. Update it there, then switch this on again.`
// The window's own limit, a little over SWITCH_LIMIT_MS, for when the main process never answers at all.
export const WINDOW_LIMIT_MS = SWITCH_LIMIT_MS + 5_000
// Switching on waits for the Windows box first, which the owner may leave up a while: the window's backstop is longer.
export const BOX_LIMIT_MS = 5 * 60_000
export const NO_ANSWER = 'Evani.App didn’t finish switching it. Check the link again.'

// Why the switch can't go on now ('' when it can). The card's own greys (Evani.Link off, no PC linked) come first.
export function blockedWhy(o: { signedIn: boolean; peers: PeripheralsPeer[] }): string {
  if (!o.signedIn) return NOT_SIGNED_IN
  if (!o.peers.length) return ''
  if (o.peers.some((p) => p.stand === 'ok' || p.stand === 'waiting')) return ''
  const p = o.peers[0]
  return p.stand === 'old' ? needsSameVersion(p.name) : otherAccount(p.name)
}

// The lines under the switch for each PC that isn't simply in step.
export function peerLines(peers: PeripheralsPeer[], on: boolean): string[] {
  return peers.flatMap((p) => (p.problem ? [p.problem] : p.stand === 'old' ? [needsSameVersion(p.name)] : p.stand === 'account' ? [otherAccount(p.name)] : p.stand === 'waiting' && on ? [waitingFor(p.name)] : []))
}

// The PCs a change is still on its way to (the card's "Waiting for <name>…" with its spinner).
export const pendingPeers = (peers: PeripheralsPeer[]): string[] => peers.filter((p) => p.pending && p.stand !== 'old' && p.stand !== 'account').map((p) => p.name)

// The notice on both PCs, raised from the applied change. here: this PC made it; else the other PC did.
export function changeNotice(on: boolean, other: string, here: boolean): string {
  const who = other || 'your other PC'
  if (here) return on ? `Allow peripherals is on for this PC and ${who}: both can use each other’s keyboard, mouse and other devices.` : `Allow peripherals is off for this PC and ${who}.`
  return on ? `${who} switched on Allow peripherals: this PC and ${who} can use each other’s keyboard, mouse and other devices.` : `${who} switched off Allow peripherals for both PCs.`
}

// The Windows box on the PC where it is switched on (No first; the main process shows it).
export function peripheralsQuestion(names: string[]): { title: string; message: string; detail: string; yes: string; no: string } {
  const who = names.length ? names.map((n) => `“${n}”`).join(', ') : 'your linked PC'
  return {
    title: 'Evani.Link',
    message: `Allow peripherals with ${who}?`,
    detail: `This PC and ${who} will be able to use each other’s keyboard and mouse, see each other’s screen when asked, and use the other PC’s camera and microphone where Evani.Link offers them. Nothing is shown or heard until it is used. It switches on on ${who} too, and both PCs show a notice. Switch it off on either PC at any time; Ctrl+Alt+Esc always takes this PC’s mouse and keyboard back.`,
    yes: 'Yes, allow',
    no: 'No'
  }
}
