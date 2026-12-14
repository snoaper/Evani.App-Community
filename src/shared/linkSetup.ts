// The Evani.Link setup card's five controls (Settings › Evani Plus › Evani.Link and screen share; the owner, 18 Nov 2026:
// "Link a PC", "Same network only" or "Over the internet", and two switches: jobs and screen), what the window is shown
// about them and every sentence of it. Pure: no Electron, no React (tests/linkSetup.test.mjs). The main process drives
// the agent (src/main/linkSetupCore.ts); the window only ever gets a LinkSetupView: no device id, token or pipe.
//
// What each control is in Evani.Link 0.5.3 (read from the carried source, rust-shell/evani-link/, never edited here):
//   - Screen: "Share this screen" (GET/PUT /v1/screen/share, API.md section 6). The agent switches it off at every start.
//     A PC this PC lets use its mouse and keyboard also sees this screen while it drives it, even with this off
//     (INTERNET_SCREEN_LINE, docs/evani-link-05x-security.md flags 2 and 8): the off line says so.
//   - Jobs: Evani.App's own PC-wide gate for work another PC sends to this one (src/main/linkJobsGate.ts). "Sync with…"
//     is what sends that work, and it does not use Evani.Link's "Open to jobs" (docs/sync-with-link-contract.md rule 4),
//     so Sync with… offers it (linkJobsGate.ts offerJobsSwitch). On by default for a PC a project is synced with; the
//     owner's Off refuses every job from another PC and is mirrored on that PC (jobsRefusedLine).
//     Evani.Link's own job engine ("Open to jobs", PUT /v1/open: Blender renders and self-tests) is read back in More
//     options, where it can be closed at once; Evani.App never opens it.
//   - Reach: Evani.Link 0.5.3 has no setting that refuses an internet path: `network: home` only makes links COUNT as
//     home (path.rs set_place_override; link_scope), which would let a link over the internet cross the edge and drag
//     files, so it is never used for this. No introductions server is compiled in (intro.rs OWN_SERVERS is empty), so
//     PCs find each other on the same network, but two PCs can still link over a direct public path (global IPv6).
//     So with such an agent "Same network only" is the fixed state, "Over the internet" is greyed (REACH_NEXT_UPDATE),
//     no setting is ever sent for it, and the status line warns in an alert tone whenever a link is not on the home
//     network. Evani.Link 0.6.1+ has `link_scope` ("local" | "internet", GET/PUT /v1/settings; its own default is
//     "internet"): the card checks for it on every read (reachSupport). "Same network only" is the default (REPO-35):
//     the first time Evani.App sees such an agent (from the main process, card open or not) it sets "local" once and
//     records that in <data>\evani-link\reach.json (linkSetupCore.ts reachChoiceStore, firstSight); a plain read never
//     writes after that. An agent that later reads "internet" without the owner's pick is shown as "Over the internet"
//     in the alert tone (reachFrom 'outside'), never switched back silently. A PC on the owner's relay trial (its own
//     introductions server at secure addresses, relayTrialOf), seen so the first time, keeps "internet" (reachFrom
//     'trial'); a trial-shaped "internet" later is an outside change; ending it is the owner's click and a
//     Windows box (trialEndQuestion). Picking "Over the internet" widens the link, so it waits for a Windows box (No
//     first); going back to "Same network only" goes at once (on a trial PC, after its box). Pairing a new PC is refused
//     while "Over the internet" is on (the pairing flow's start: problem 'internet-on'). Over the internet the pointer doesn't cross the
//     screen edge and files aren't dragged (REPO-35; the agent enforces it): INTERNET_COPY_NOTICE says to copy and paste.

import { INTERNET_SCREEN_LINE, quotedName, type OwnerQuestion } from './linkPair'
import type { BuiltInLinkView } from './linkAgent'
import { builtInLinkWords, publicNetworkBlocks } from './linkAgent'
import { EMPTY_PERIPHERALS, PERIPHERALS_LABEL, needsSameVersion, type PeripheralsView } from './linkPeripherals'

// Where a link runs now, from Evani.Link's path kind (API.md section 3, "Path status").
export type LinkPlace = 'home' | 'internet' | 'relay' | ''

export function placeOfPath(path: any): LinkPlace {
  switch (String(path?.kind ?? '')) {
    case 'direct_same_network':
    case 'direct_this_computer':
      return 'home'
    case 'direct_internet':
      return 'internet'
    case 'relayed_own':
      return 'relay'
  }
  return ''
}

export interface LinkSetupPeer {
  h: string // its row's handle: random, fresh on every read (the window never gets a device id; security review S1)
  name: string
  linked: boolean
  place: LinkPlace
  mismatch: boolean // it runs another Evani.Link version (`link` update_needed): nothing works between the two
  sharing: boolean // it shares its screen now (GET /v1/screen/sources): it can be looked at and streamed from here
  hotkey: string // its switch hotkey here (GET /v1/input peers[].switch_hotkey; '' when none)
  drive: DriveState // can this PC use it full screen now (its hotkey), from GET /v1/input peers[].state
  mayUseThis: boolean // this PC lets it use this PC's mouse and keyboard (GET /v1/input peers[].allowed)
}

// Whether this PC can use the other PC full screen with its hotkey (Evani.Link 0.5.3, API.md 7.y: the hotkey needs this
// PC's "Share keyboard and mouse" on and the other PC letting this PC use it). From GET /v1/input peers[].state: ready
// (or in use now): yes; refused: the other PC hasn't let this PC use it; off: mouse and keyboard is off here; offline or
// connecting: not reachable now; anything else: not known.
export type DriveState = 'ready' | 'refused' | 'mouse_off' | 'offline' | 'unknown'

export function driveOf(state: unknown, mouseOn: boolean): DriveState {
  if (!mouseOn) return 'mouse_off'
  switch (String(state ?? '')) {
    case 'ready':
    case 'controlling':
    case 'controlled_by':
      return 'ready'
    case 'refused':
      return 'refused'
    case 'off':
      return 'mouse_off'
    case 'offline':
    case 'connecting':
      return 'offline'
  }
  return 'unknown'
}

// How the PCs reach each other (Evani.Link 0.6.1+ link_scope). Anything the agent says but "internet" is "local".
export type ReachScope = 'local' | 'internet'
export const reachOf = (v: unknown): ReachScope => (v === 'internet' ? 'internet' : 'local')
// yes: the running agent has link_scope; update: it answered without it (before 0.6.1): the choice comes with the next
// Evani.Link update and nothing is sent; unknown: its settings couldn't be read (or not read yet).
export type ReachSupport = 'yes' | 'update' | 'unknown'
export const hasLinkScope = (settings: unknown): boolean => !!settings && typeof settings === 'object' && 'link_scope' in (settings as object)
// The owner's relay trial (REPO-35, his Yes of 18 Nov 2026): the agent uses its own introductions server (Evani.Link
// 0.6.x settings `introductions: { choice: "own", servers: [...] }`). Only the trial PCs have one. Link 0.6.2 moves such
// a PC to "internet" by the same test (scope.rs saved_scope: choice "own"); Evani.App also asks that every server be a
// secure address (review F3): https, a host name, no user name or password, no spaces or control characters. The
// setup flow takes the trial only when it first sees the agent (linkSetupCore.ts sight).
export function secureIntroAddress(x: unknown): boolean {
  if (typeof x !== 'string' || x.length > 2048 || !/^https:\/\//i.test(x) || /[\s\u0000-\u001f\u007f]/.test(x)) return false
  try {
    const u = new URL(x)
    return u.protocol === 'https:' && u.hostname !== '' && u.username === '' && u.password === ''
  } catch {
    return false
  }
}
export function relayTrialOf(settings: unknown): boolean {
  const i = (settings as { introductions?: { choice?: unknown; servers?: unknown } } | null)?.introductions
  return !!i && typeof i === 'object' && i.choice === 'own' && Array.isArray(i.servers) && i.servers.length > 0 && i.servers.every(secureIntroAddress)
}
// Why the choice shown is what it is: the owner picked it here, Evani.App's one-time default, the relay trial kept,
// or an agent set to "Over the internet" outside this card (shown in the alert tone, never switched back silently).
export type ReachFrom = 'owner' | 'default' | 'trial' | 'outside'

// A switch's state as the agent (or the gate) said it last: 'unknown' until it has been read.
export type SwitchState = 'on' | 'off' | 'unknown'

export interface LinkSetupView {
  ready: boolean // the agent answered the last read
  screen: SwitchState
  watchers: string[] // the PCs watching this screen now (names)
  jobs: SwitchState // Evani.App's gate for work from another PC
  jobsOffered: boolean // Sync with… is in this Evani.App: the jobs switch can be used
  jobsOwnerOff: boolean // the owner switched it off (else Off only means no project is synced yet)
  jobsRefusedBy: string[] // linked PCs whose own jobs switch is off for this PC (the mirrored line)
  agentJobs: { open: boolean; text: string; limits: string[] } | null // Evani.Link's own "Open to jobs", read back
  reachEnforced: boolean // the agent itself keeps links on the same network (link_scope "local", read back)
  reach: ReachScope // the choice shown: "internet" only when the agent read back "internet" and the owner picked it
  reachSupport: ReachSupport // whether the running agent has link_scope (yes), is older (update) or couldn't be asked
  reachFrom: ReachFrom // why reach is what it is ('default' until the owner picks; the trial; an outside change)
  peers: LinkSetupPeer[]
  mouse: boolean // this PC's "Share keyboard and mouse" is on (the hotkeys need it)
  sharp: boolean // the sharper picture (up to 1440p) for every screen received from another PC (linkSharpCore.ts)
  sharpOffered: boolean // the agent answered: the sharper picture can be asked for
  // "Allow peripherals" (shared/linkPeripherals.ts): the one switch, mirrored on the other PC.
  peripherals: PeripheralsView
  failed: string // the honest sentence after a switch that didn't take ('' when none)
  note: string // a plain line after an action ('' when none)
}

export const EMPTY_SETUP_VIEW: LinkSetupView = {
  ready: false,
  screen: 'unknown',
  watchers: [],
  jobs: 'off',
  jobsOffered: false,
  jobsOwnerOff: false,
  jobsRefusedBy: [],
  agentJobs: null,
  reachEnforced: false,
  reach: 'local',
  reachSupport: 'unknown',
  reachFrom: 'default',
  peers: [],
  mouse: false,
  sharp: false,
  sharpOffered: false,
  peripherals: EMPTY_PERIPHERALS,
  failed: '',
  note: ''
}

// The keys a LinkSetupView may carry, and nothing else (tests/linkSetup.test.mjs checks every view sent to the window).
export const SETUP_VIEW_KEYS = Object.keys(EMPTY_SETUP_VIEW).sort()

// ---- The card's words ----

export const LINK_A_PC_LABEL = 'Link a PC'
export const STEP_OF = (n: 1 | 2 | 3): string => `Step ${n} of 3`
export const TYPE_CODE_LINK = 'Already have a code? Type it'

export const REACH_LABEL = 'How your PCs reach each other'
export const REACH_LOCAL = 'Same network only'
export const REACH_LOCAL_LINE = 'Your PCs find each other on your own Wi‑Fi or router.'
// Security review S4: until the agent can refuse an internet path (0.6.1's link_scope), the choice is not in force.
export const REACH_NOT_ENFORCED = 'This version can’t block a link over the internet yet. The line at the top turns red if it happens.'
export const REACH_LOCAL_ENFORCED = 'Your PCs find each other on your own Wi‑Fi or router. Nothing goes over the internet.'
export const REACH_INTERNET = 'Over the internet'
export const REACH_INTERNET_LINE = 'Your PCs can link from different places, straight from one PC to the other.'
// An agent before Evani.Link 0.6.1 (no link_scope): the choice is held back, and nothing is sent.
export const REACH_NEXT_UPDATE = 'This choice comes with the next Evani.Link update.'
export const REACH_CANT_CHECK = 'Couldn’t check this choice just now. Check the link again.'
// A "local" that didn't read back (the agent refused it or didn't answer).
export const REACH_NOT_IN_FORCE = 'Evani.Link didn’t take this just now. Check the link again.'
// Over the internet: see REPO-35. What the card says about it:
export const INTERNET_COPY_NOTICE = 'Over the internet the pointer doesn’t move across to the other screen and files can’t be dragged across. Copy and paste them instead, or use the other PC full screen with its hotkey.'
// Evani.Link 0.6.1's refusal code not_on_this_network, plainly (shared/linkAgent.ts peerOf uses it for a peer's line).
export { notOnThisNetworkLine } from './linkAgent'
export const REACH_WHAT = 'Same network only'
// The owner's relay trial on this PC (reachFrom 'trial'): kept, and ended only by his click and a Windows box.
export const REACH_TRIAL_LINE = 'On for your relay trial. Choosing Same network only ends the trial on this PC; Evani.App asks you first.'
// "internet" set outside this card (reachFrom 'outside'): shown, never switched back silently.
export const REACH_OUTSIDE_LINE = 'Evani.Link was set to Over the internet outside this card. Choose Same network only, or keep it.'
export const REACH_KEEP = 'Keep it'
// Evani.Link 0.6.x turns its relay and introductions back on only when it next starts (its settings PUT: needs_restart).
export const REACH_RESTART_NOTE = 'Over the internet is on. It fully takes effect the next time Evani.Link starts.'
export const REACH_INTERNET_WHAT = 'Over the internet'

export const SCREEN_LABEL = 'Let my other PC see this PC’s screen'
export const SCREEN_OFF_LINE =
  'Off. Your other PC can’t look at this screen on its own. While you let it use this PC’s mouse and keyboard, it does see the screen as it works.'
export function screenOnLine(peers: LinkSetupPeer[], watchers: string[]): string {
  if (watchers.length) return `On. ${watchers.join(', ')} ${watchers.length > 1 ? 'are' : 'is'} looking at this screen now.`
  const names = peers.map((p) => p.name)
  return `On. ${names.length ? names.join(', ') : 'Your linked PCs'} can look at this screen whenever ${names.length > 1 ? 'they ask' : 'it asks'}.`
}

// The screen switch's line while it doesn't read On: the copy installed by hand runs it (S7), why it is greyed, or Off.
export function screenOffLine(run: string, greyWhy: string): string {
  if (run === 'other-copy') return OTHER_COPY_SCREEN_LINE
  return greyWhy ? `${greyWhy} ${SCREEN_OFF_LINE}` : SCREEN_OFF_LINE
}

export const JOBS_LABEL = 'Let my other PC run jobs on this PC'
export const JOBS_OFF_LINE = 'Off. Your other PC can’t start work here. What you type there runs there.'
export const JOBS_ON_LINE = 'On. Your other PC can send work here for a project you sync with it.'
// Off only because no project is synced yet (the owner never switched it off).
export const JOBS_NONE_LINE = 'Comes on by itself when you sync a project with your other PC (right-click a project, Sync with…).'
// The mirrored line: a linked PC has its own switch off for this one, so work typed here doesn't go there.
export function jobsRefusedLine(names: string[]): string {
  if (!names.length) return ''
  const who = names.join(', ')
  return names.length > 1 ? `${who} have this switched off, so work you type here doesn’t go there.` : `${who} has this switched off, so work you type here doesn’t go there.`
}

export const NEEDS_POWER = 'Turn Evani.Link on first.'
export const NEEDS_PAIRING_DONE = 'Finish linking the new PC first, then switch this on.'
// Unlinking a PC that was watching this screen switches sharing off, so it stops seeing it at once (security review S2).
export const unlinkedWatcherNote = (name: string): string => `${name} was unlinked. Screen sharing was switched off so ${name} stops seeing this screen. Switch it on again if you want.`
// The copy of Evani.Link installed by hand runs (security review S7): Evani.App doesn't know what it shares.
export const OTHER_COPY_SCREEN_LINE = 'Run by the Evani.Link you installed by hand. Check its own screen-sharing switch there.'
// A read that failed (security review M2): what the agent shares is not known, so it is never shown as Off.
export const CANT_READ = 'Couldn’t check Evani.Link just now. Check the link again.'
export const SCREEN_UNKNOWN_LINE = 'Can’t read whether screen sharing is on. Check the link again, or switch it off to be sure.'
export const SCREEN_SWITCH_OFF = 'Switch off'
export const CHECK_AGAIN = 'Check again'
export const LIST_CHANGED = 'The list of linked PCs changed. Check again.'
export const NEEDS_LINK = 'Link a PC first.'

export const MORE_OPTIONS = 'More options'
export const UNLINK_LABEL = 'Unlink a PC'
export const unlinkAsk = (name: string): string => `Unlink ${name}? It won’t be able to link with this PC any more until you link them again with a new code.`
export const AGENT_JOBS_LABEL = 'Evani.Link’s own jobs'
export const AGENT_JOBS_HELP = 'Evani.Link can also run its own kinds of work for a linked PC, such as a Blender render. Evani.App never opens this; if it is open, close it here.'
export const AGENT_JOBS_CLOSE = 'Close to jobs'
export const HOTKEYS_LINE = 'Alt+Shift and a number shows that PC full screen. Ctrl+Alt+Esc always takes this PC’s mouse and keyboard back.'

// ---- "Your other PC's screen": look at it, stream it, use it full screen with its hotkey ----

export const OTHER_SCREEN_LABEL = 'Your other PC’s screen'
export const LOOK_BUTTON = 'Look at it'
export const LOOK_CLOSE = 'Close'
export const LIVE_STREAM_LINE = 'To stream it, pick it in the Live tab’s Screen share.'

// What the card says about one linked PC's screen: can it be looked at (it shares), and why not.
export function otherScreenLine(p: Pick<LinkSetupPeer, 'name' | 'linked' | 'mismatch' | 'sharing'>): string {
  if (p.mismatch) return `${p.name} has a different Evani.App version, so its screen can’t show here. Update Evani.App on both PCs.`
  if (!p.linked) return `${p.name} isn’t reachable right now. Both PCs need Evani.Link on, on the same home network.`
  if (p.sharing) return `${p.name} is sharing its screen. Look at it here. ${LIVE_STREAM_LINE}`
  return `${p.name} isn’t sharing its screen. Switch on “${PERIPHERALS_LABEL}” in this card: it switches on on both PCs.`
}

// The hotkey's line: what pressing it does now, or what is missing first ('' when that PC has no hotkey).
export function hotkeyLine(p: Pick<LinkSetupPeer, 'name' | 'hotkey' | 'drive' | 'linked' | 'mismatch'>): string {
  if (!p.hotkey) return ''
  const k = p.hotkey
  if (p.mismatch) return `${k} shows ${p.name} full screen once both PCs run the same Evani.App version.`
  switch (p.drive) {
    case 'ready':
      return `${k}: ${p.name} full screen, used with this PC’s mouse and keyboard. ${k} again comes back.`
    case 'mouse_off':
      return `${k} shows ${p.name} full screen once “${PERIPHERALS_LABEL}” is on.`
    case 'refused':
      return `${k} works once “${PERIPHERALS_LABEL}” is on for ${p.name} too.`
    case 'offline':
      return `${k} shows ${p.name} full screen when it is reachable.`
  }
  return p.linked ? `${k} shows ${p.name} full screen.` : `${k} shows ${p.name} full screen when it is reachable.`
}

// Under the screen switch, once it is on: a PC that may look can't yet use this PC with its own hotkey.
export function screenControlHint(peers: Pick<LinkSetupPeer, 'name' | 'mayUseThis'>[]): string {
  const not = peers.filter((p) => !p.mayUseThis).map((p) => p.name)
  if (!not.length) return ''
  return `To also let ${not.join(', ')} use this PC full screen with its own hotkey (Alt+Shift and a number), switch on “${PERIPHERALS_LABEL}”.`
}

// "Allow peripherals" is never greyed out and never silent (the fix to the old "Mouse and keyboard" button, 19 Nov
// 2026, folded in): when it can't switch on, the line under it says why and what to do ('' when it can). A linked PC
// on another Evani.App version is named with the existing "same version" line.
export function peripheralsWhy(v: { enabled: boolean; run: string; peers: { name: string; mismatch?: boolean }[] }): string {
  if (!v.enabled) return 'Switch Evani.Link on first (the switch at the top of this card), then switch on Allow peripherals.'
  if (v.run !== 'running') return 'Evani.Link isn’t running yet. Wait until the line at the top of this card says it is on, then try again.'
  if (!v.peers.length) return 'Link a PC first (Link a PC, above). Allow peripherals is for a linked PC.'
  if (v.peers.every((p) => p.mismatch)) return needsSameVersion(v.peers[0].name)
  return ''
}

// The honest line when a switch didn't take: it never shows a state the agent didn't give.
export const couldntSwitchOff = (what: string): string => `Couldn’t switch off ${what}. It may still be on. Try again.`
export const couldntSwitchOn = (what: string): string => `Couldn’t switch on ${what}. Try again.`
export const SCREEN_WHAT = 'screen sharing'
export const JOBS_WHAT = 'jobs from your other PC'
export const AGENT_JOBS_WHAT = 'Evani.Link’s own jobs'

// ---- The Windows boxes (the main process shows them; a script in the page can't press them; No first) ----

const namesOf = (peers: Pick<LinkSetupPeer, 'name'>[]): string => (peers.length ? peers.map((p) => quotedName(p.name)).join(', ') : 'your linked PCs')

export function screenQuestion(peers: Pick<LinkSetupPeer, 'name'>[]): OwnerQuestion {
  const who = namesOf(peers)
  return {
    title: 'Evani.Link',
    message: `Let ${who} see this PC’s screen?`,
    // Security review S3: what Evani.Link 0.5.3 really gives (screen.rs direct_link takes a direct internet path too,
    // and global IPv6 counts as internet), and what the watching PC may do with the picture (Evani.Live).
    detail: `${who} will be able to look at this screen whenever ${peers.length > 1 ? 'they ask' : 'it asks'}, on your home network, or over the internet when your PCs link directly (some home networks do this). Evani.Link records nothing. Your other PC can show it in Evani.Live, including going live with it. A PC linked later doesn’t get this: it starts with screen sharing off. Switch it off here at any time; it is also off every time Evani.Link starts. ${INTERNET_SCREEN_LINE}`,
    yes: 'Yes, let it see',
    no: 'No'
  }
}

// "Over the internet" widens who can reach this PC's link, so it waits for the main process's Windows box (No first).
export function reachQuestion(peers: Pick<LinkSetupPeer, 'name'>[]): OwnerQuestion {
  const who = namesOf(peers)
  return {
    title: 'Evani.Link',
    message: 'Let your PCs link over the internet?',
    detail: `${who} will be able to link with this PC from a different place, straight from one PC to the other, not only on your home network. Over the internet the pointer doesn’t move across to the other screen and files can’t be dragged across: copy and paste them instead. Screen sharing and jobs keep their own switches. Choose Same network only here at any time to go back.`,
    yes: 'Yes, over the internet',
    no: 'No'
  }
}

// Ending the owner's relay trial on this PC (reachFrom 'trial'): his own click, then this box (No first).
export function trialEndQuestion(): OwnerQuestion {
  return {
    title: 'Evani.Link',
    message: 'End your relay trial on this PC?',
    detail: 'This PC goes back to Same network only: it links only on your own Wi‑Fi or router and stops using your relay. Choose Over the internet here later to go back.',
    yes: 'Yes, Same network only',
    no: 'No'
  }
}

export function jobsQuestion(peers: Pick<LinkSetupPeer, 'name'>[]): OwnerQuestion {
  const who = namesOf(peers)
  return {
    title: 'Evani.Link',
    message: `Let ${who} run jobs on this PC?`,
    detail: `${who} will be able to send work to this PC for a project you sync with it (Sync with…), and that work runs here with this PC’s files and tools. Each project still needs its own Yes on this PC, and only a PC signed in to the same Evani account can send it. A PC linked later gets this only for a project you sync with it. Switch it off here at any time; work already running here can be stopped from its card.`,
    yes: 'Yes, let it run jobs',
    no: 'No'
  }
}

// ---- The status line: one dot, one sentence ----

export type SetupTone = 'good' | 'busy' | 'bad' | 'off' | 'alert'

const PLACE_WORDS: Record<LinkPlace, string> = { home: 'same network', internet: 'over the internet', relay: 'through your relay', '': '' }

export function setupStatus(v: BuiltInLinkView, s: LinkSetupView | null, nowMs: number): { tone: SetupTone; text: string; lines: string[] } {
  if (!v.enabled || v.run === 'off') {
    const w = builtInLinkWords(v)
    if (w.tone === 'bad' || w.tone === 'busy') return { tone: w.tone, text: w.title, lines: w.lines }
    return { tone: 'off', text: 'Off. Turn it on to link your PCs.', lines: [] }
  }
  if (v.run !== 'running' || v.unanswered) {
    const w = builtInLinkWords(v)
    return { tone: w.tone === 'good' ? 'busy' : w.tone, text: w.title, lines: w.lines }
  }
  if (!v.peers.length) return { tone: 'busy', text: 'On. Not linked to another PC yet.', lines: [] }
  // Over the internet, from the setup read (it has each link's place) or the card's view (its path words).
  const away = (s?.peers ?? []).filter((p) => p.linked && (p.place === 'internet' || p.place === 'relay'))
  const awayNames = new Set(away.map((p) => p.name))
  for (const p of v.peers) if (p.linked && /internet|relay/.test(p.path ?? '')) awayNames.add(p.name)
  const linked = v.peers.filter((p) => p.linked)
  // A link over the internet the owner chose (and the agent read back) is not an alert (the copy-and-paste notice is
  // under the choice itself, once).
  if (awayNames.size && s?.reach === 'internet' && s.reachSupport === 'yes' && s.reachFrom !== 'outside') {
    const how = linked.map((p) => (awayNames.has(p.name) ? `${p.name}, over the internet` : p.name))
    return { tone: 'good', text: `Linked with ${how.join('; ')}.`, lines: [] }
  }
  if (awayNames.size) {
    const names = [...awayNames]
    return {
      tone: 'alert',
      text: `Linked with ${names.join(', ')} over the internet, not your home network.`,
      lines: ['This version is meant for PCs on the same network. If you didn’t expect this, unlink that PC in More options, or switch Evani.Link off.']
    }
  }
  if (linked.length) {
    const how = linked.map((p) => {
      const sp = s?.peers.find((x) => x.name === p.name)
      return sp?.place ? `${p.name}, ${PLACE_WORDS[sp.place]}` : p.name
    })
    return { tone: 'good', text: `Linked with ${how.join('; ')}.`, lines: v.peers.filter((p) => !p.linked).map((p) => `${p.name}: ${p.reason}`) }
  }
  const mism = v.peers.filter((p) => p.mismatch)
  if (mism.length === v.peers.length) return { tone: 'bad', text: `${mism.map((p) => p.name).join(', ')} has a different Evani.App version. Update Evani.App on both PCs.`, lines: [] }
  const next = v.peers
    .map((p) => p.nextAttemptAt ?? 0)
    .filter((t) => t > nowMs)
    .sort((a, b) => a - b)[0]
  const names = v.peers.map((p) => p.name).join(', ')
  if (next) return { tone: 'busy', text: `${names} isn’t answering. Trying again in ${Math.max(1, Math.ceil((next - nowMs) / 1000))} s.`, lines: [] }
  return { tone: 'bad', text: `${names} isn’t answering.`, lines: v.peers.map((p) => p.reason).filter(Boolean) }
}

// The fix banner under the status line: only when needed (the firewall, or Windows calls the network Public).
export function fixBanner(v: BuiltInLinkView): 'firewall' | 'network' | null {
  if (v.run !== 'running') return null
  if (publicNetworkBlocks(v)) return 'network'
  if (v.firewall && v.firewall.state !== 'blocked_on_network' && (v.firewall.fix || v.firewall.state === 'missing' || v.firewall.state === 'other_copy')) return 'firewall'
  return null
}

// ---- Evani.Link's "Open to jobs" limits (API.md section 3, "Open conditions") in plain words ----

export function openLimits(c: any): string[] {
  if (!c || typeof c !== 'object') return []
  const out: string[] = []
  if (c.mains_only === true) out.push('Only while plugged in')
  if (Number(c.idle_minutes) > 0) out.push(`Only after ${Number(c.idle_minutes)} minutes without use`)
  if (c.hours && Number.isInteger(c.hours.start) && Number.isInteger(c.hours.end)) out.push(`Only from ${c.hours.start}:00 to ${c.hours.end}:00`)
  if (Number(c.max_cpu_percent) > 0) out.push(`Processor up to ${Number(c.max_cpu_percent)}%`)
  if (Number(c.max_gpu_percent) > 0) out.push(`Graphics card up to ${Number(c.max_gpu_percent)}%`)
  if (Number(c.max_ram_percent) > 0) out.push(`Memory up to ${Number(c.max_ram_percent)}%`)
  if (Number(c.max_disk_bytes) > 0) out.push(`Disk up to ${Math.round(Number(c.max_disk_bytes) / 1e9)} GB`)
  if (c.ask_each_job === true) out.push('Asks before each job')
  return out
}
