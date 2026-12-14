// Evani.Link built into Evani.App (docs/evani-link-built-in.md): what the window shows about the agent Evani.App
// carries, starts and watches. Pure: no Electron, no React (tests/linkAgent.test.mjs).

import { versionMismatchLine } from './linkPreview'
import { peerDeviceOf, type LinkDeviceView, type LinkSpeed } from './linkDevice'
import type { PeerHealthFacts } from './pcHealth'

// Evani.Link runs on Windows and on a Mac (the owner, 2026-11-20: the Mac gets the full version, screen, keyboard, mouse
// and clipboard, so a tester's Mac can link to his PC). The Mac app (the Electron build made on Codemagic) carries the
// agent and the command line for its own kind of Mac (codemagic.yaml, scripts/release-build.mjs step 1c). On any other
// system the agent reports 'unsupported' with this line, which Settings › Evani Plus shows as "Evani.Link isn’t
// available here"; the quick switch, pairing and the sidebar's link state stay hidden (tests/linkMac.test.mjs).
export const LINK_NOT_ON_THIS_SYSTEM = 'Evani.Link is built into Evani.App on Windows and Mac only.'

// '' where Evani.Link can run on this kind of computer, else why not.
export function linkPlatformBlock(platform: string): string {
  return platform === 'win32' || platform === 'darwin' ? '' : LINK_NOT_ON_THIS_SYSTEM
}

// The Evani.Link programs Evani.App carries on each system (and copies into its data folder to run). Windows: the agent,
// the command line, the firewall helper and the camera's one-time setup. Mac: the agent and the command line only
// (no Windows firewall, and the other PC's camera as a camera in call apps is Windows 11's own).
export interface LinkPrograms {
  agent: string
  cli: string
  firewall: string | null
  cameraSetup: string | null
  all: string[]
}
export function linkPrograms(platform: string): LinkPrograms {
  if (platform === 'win32') {
    const p = { agent: 'evani-link-agent.exe', cli: 'evani-link.exe', firewall: 'evani-link-firewall.exe', cameraSetup: 'evani-link-camera-setup.exe' }
    return { ...p, all: [p.agent, p.cli, p.firewall, p.cameraSetup] }
  }
  return { agent: 'evani-link-agent', cli: 'evani-link', firewall: null, cameraSetup: null, all: ['evani-link-agent', 'evani-link'] }
}

// ---- A Mac's permissions (macOS asks for them; Evani.App never changes them itself) ----
//
// Evani.App starts the agent, so macOS asks for the permissions in Evani.App's name and lists "Evani.App" in System
// Settings › Privacy & Security. Screen Recording: to show this Mac's screen on the other PC. Accessibility: to share
// this Mac's keyboard and mouse, both ways. Local Network: to find and link the other PC at home (macOS asks once, the
// first time; it has no way to read the answer back, so the line is a plain reminder).
export type MacPermissionKey = 'screen' | 'accessibility' | 'localNetwork'
// What Electron reads (systemPreferences): 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'.
export interface MacPermissionState {
  screen: string
  accessibility: boolean | null
}
export const MAC_PERMISSION_PANES: Record<MacPermissionKey, string> = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  localNetwork: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'
}
export const MAC_PERMISSIONS_TITLE = 'This Mac’s permissions'
export interface MacPermissionRow {
  key: MacPermissionKey
  title: string
  line: string
  ok: boolean | null // null: macOS doesn't say
  button: string
}
export function macPermissionRows(m: MacPermissionState): MacPermissionRow[] {
  const screenOk = m.screen === 'granted' ? true : m.screen === 'unknown' || !m.screen ? null : false
  return [
    {
      key: 'screen',
      title: 'Screen Recording',
      ok: screenOk,
      line: screenOk
        ? 'Allowed: your other PC can see this Mac’s screen when you share it.'
        : 'Needed to show this Mac’s screen on your other PC. Click Open, switch on Evani.App under Screen & System Audio Recording, then quit and reopen Evani.App.',
      button: 'Open'
    },
    {
      key: 'accessibility',
      title: 'Accessibility',
      ok: m.accessibility,
      line: m.accessibility
        ? 'Allowed: the keyboard and mouse can be shared with your other PC.'
        : 'Needed to share the keyboard and mouse with your other PC. Click Open, switch on Evani.App under Accessibility, then switch Evani.Link off and on again here.',
      button: 'Open'
    },
    {
      key: 'localNetwork',
      title: 'Local Network',
      ok: null,
      line: 'When macOS asks whether Evani.App may find devices on your local network, click Allow. If you clicked Don’t Allow, click Open and switch Evani.App on under Local Network.',
      button: 'Open'
    }
  ]
}
export const isMacPermissionKey = (k: unknown): k is MacPermissionKey => k === 'screen' || k === 'accessibility' || k === 'localNetwork'

// off: the owner switched the built-in Evani.Link off; not-built: this Evani.App doesn't carry it (the build failed
// or was left out); starting: being started; running: up; restarting: it stopped by itself and starts again;
// failing: it keeps stopping; other-copy: the Evani.Link installed by hand runs and wasn't taken over; unsupported:
// not on this kind of computer or in this kind of Evani.App (a test copy).
export type BuiltInLinkRun = 'off' | 'not-built' | 'starting' | 'running' | 'restarting' | 'failing' | 'other-copy' | 'unsupported'

export interface BuiltInLinkPeer {
  name: string
  linked: boolean
  text: string // Evani.Link's own words for the link ("Linked", "Reconnecting")
  reason: string // why not linked, in plain words ('' when linked)
  mismatch?: boolean // it runs a different Evani.Link version ("Update needed"): the two can't link
  state?: string // Evani.Link's own `link` value (ready, reconnecting, update_needed, offline…)
  path?: string // how the two are linked, in plain words ("home network, direct"); '' when not linked
  nextAttemptAt?: number // not linked: when Evani.Link tries again (ms since 1970), for "Reconnecting in N s"
  linkedAt?: number // when it was last seen linked (ms since 1970): Evani.App's own note, else Evani.Link's last_seen
  // The sidebar's status box (shared/linkDevice.ts):
  id?: string // its Evani.Link device id (64 hex): the key its icon choice is remembered under
  device?: LinkDeviceView // which kind of computer it is and the icon it gets (the owner's pick, measured, or a guess)
  speed?: LinkSpeed // the link's speed and response, only while Evani.Link reports them (its screen is shown here)
  // Its Evani.App's health, from project sync's hellos (shared/pcHealth.ts): absent when it isn't synced in any project.
  health?: PeerHealthFacts
}

// Evani.App's own check of this PC's network (src/main/linkAgent.ts networkCheck), only while Windows has the current
// network marked Public: Windows then drops every incoming connection unless a firewall rule covers Public networks,
// and Evani.Link's own rule covers only Private and Domain ones. So the other PC can't reach this one (found
// 2026-11-18: the owner's home network "MadHouse" was marked Public; .evani/tmp/link-drops/FINDINGS.md).
export interface LinkPublicNetwork {
  name: string // the network's name as Windows shows it ('' when it has none)
  covered: boolean // a rule for this Evani.Link also covers Public networks (the owner chose "Also allow on public networks")
  wifi?: boolean // it is a Wi-Fi network (which Windows settings page to open)
}

export interface BuiltInLinkView {
  run: BuiltInLinkRun
  version: string // the Evani.Link this Evani.App carries
  runningVersion: string // the one running now ('' when none)
  reason: string // why it isn't running, in plain words ('' when it is)
  device: string // this PC's name in Evani.Link
  peers: BuiltInLinkPeer[]
  // Evani.Link's own firewall check (GET /v1/status). From 0.5.3: state "blocked_on_network" (the rule doesn't cover the
  // network type Windows has now; its fix is the helper's `add --public-local`), and the network types it saw.
  firewall: { state: string; text: string; fix: boolean; active?: string[]; covered?: string[] } | null
  tookOver: { at: number; from: string } | null // took over from the Evani.Link installed by hand
  handCopyGone: boolean // no Evani.Link installed by hand on this PC (never was, or it was uninstalled)
  restarts: number // times it was started again after stopping by itself, since Evani.App started
  enabled: boolean // the owner's switch
  // Evani.Link has been set up on this PC (switched on once, or already on from before): the sidebar's quick switch shows
  // only then (linkSwitchCore.ts linkSetUp). Absent/false: a new PC that never switched it on.
  setUp?: boolean
  // Switched off: the shared mouse and keyboard are switched off through the agent before it stops (so no other PC
  // keeps control of this one, whichever copy of Evani.Link starts next). 'failed': the agent couldn't be reached
  // for it; the card says so plainly instead of a plain "off". Cleared when it is switched on again.
  sharingOff?: 'failed'
  // Switched off, and the Evani.Link installed by hand runs (Evani.App started it again as it handed back, or it was
  // never taken over). Evani.App doesn't control that copy, so the card never says a plain "off" then: it says that copy
  // runs, may share this PC's mouse and keyboard, and how to stop it (HAND_COPY_RUNNING).
  handCopyRunning?: true
  // Windows has this PC's current network marked Public (LinkPublicNetwork); absent when it isn't, or not known.
  publicNetwork?: LinkPublicNetwork
  // Ours runs but its local API hasn't answered for a while (UNANSWERED_MS): the peers shown are the last ones it gave,
  // so the card and the sidebar say it isn't answering instead of a "linked" that may no longer be true.
  unanswered?: true
  // Evani.Link's line about the last thing that happened (a file drag's result, …: its input `notice`), while ours
  // runs (linkView.ts). Absent: nothing yet.
  inputNotice?: string
  // This PC's own icon in the sidebar's status box (shared/linkDevice.ts): read once on this PC (the chassis type or a
  // battery on Windows, hw.model on a Mac), or the owner's pick. Absent: not read yet, or an older main side.
  thisDevice?: LinkDeviceView
  // On a Mac only: what macOS says about Evani.App's Screen Recording and Accessibility permissions (macPermissionRows).
  mac?: MacPermissionState
}

// What switching it on again does to them: nothing. Sharing and each PC's "may use this PC" stay off until the person
// switches them on again (the agent keeps them in its own settings).
export const SHARING_OFF_FAILED =
  'Evani.App couldn’t switch off the shared mouse and keyboard before Evani.Link stopped, so another PC may still be allowed to use this one. If you start Evani.Link another way, switch sharing off there first.'

export const HAND_COPY_RUNNING =
  'That copy can share this PC’s mouse and keyboard, and Evani.App doesn’t control it. To stop sharing, switch it off from its tray icon or close it there; Ctrl+Alt+Esc takes this PC back at once.'
export const HAND_COPY_NOT_DRIVEN = 'Evani.App doesn’t link PCs or share the mouse and keyboard through it: its own tray icon does that.'

export const EMPTY_BUILT_IN_LINK: BuiltInLinkView = {
  run: 'starting',
  version: '',
  runningVersion: '',
  reason: '',
  device: '',
  peers: [],
  firewall: null,
  tookOver: null,
  handCopyGone: false,
  restarts: 0,
  enabled: true
}

// Evani.Link's `link_scope` (0.6.1, GET/PUT /v1/settings, its API.md): "Same network only" (`local`) or "Over the internet"
// (`internet`). Public internet linking stays off (REPO-35): from 0.6.2 the agent itself defaults to `local` and reads a
// settings file it can't use as `local`. Only the setup screen (src/main/linkSetupCore.ts) sends it: `local`, or
// `internet` after the owner's Yes on the Windows box (tests/linkRelease.test.mjs, S5, holds every other file to
// never writing it). This file only reads it back, fail closed: only the exact answer `internet` is
// "Over the internet". A missing, damaged or new value is `unknown`, shown as not confirmed and handled as `local`, so it
// can never widen anything (the security review of 0.6.1, S4).
export type LinkScope = 'local' | 'internet'
export type LinkScopeRead = LinkScope | 'unknown'
export const LINK_SCOPE_DEFAULT: LinkScope = 'local'
export const linkScopeOf = (settings: unknown): LinkScopeRead => {
  const v = (settings as { link_scope?: unknown } | null | undefined)?.link_scope
  return v === 'local' ? 'local' : v === 'internet' ? 'internet' : 'unknown'
}
// What a read scope means when deciding anything (narrowing, what to show as allowed): `unknown` is `local`.
export const linkScopeInForce = (read: LinkScopeRead): LinkScope => (read === 'internet' ? 'internet' : 'local')
export const LINK_SCOPE_WORDS: Record<LinkScopeRead, string> = {
  local: 'Same network only',
  internet: 'Over the internet',
  unknown: 'Same network only (not confirmed)'
}

// The refusal and the path reason Evani.Link 0.6.1 gives for a PC that is not on this network while "Same network only"
// is on, at this PC or the other (its API.md "Refusal reasons" and section 3 "Path status": `path.reason`, the same code
// in `refused`, QUIC close code 15). peerOf shows it as notOnThisNetworkLine, in place of the agent's own sentence.
export const NOT_ON_THIS_NETWORK = 'not_on_this_network'

// Evani.Link's peer `link` values (its API.md section 3) that mean the two PCs run different versions.
const VERSION_STATES = new Set(['update_needed', 'checking_version'])

// Evani.Link 0.6.1's refusal code not_on_this_network (Same network only, the other PC is elsewhere), plainly.
export const notOnThisNetworkLine = (name: string): string => `${name || 'Your other PC'} isn’t on this network, and you chose Same network only. Put both PCs on the same network, or choose Over the internet.`

// One peer from Evani.Link's GET /v1/peers, in plain words. `ours`: this PC's Evani.Link version (GET /v1/status).
export function peerOf(p: any, ours = ''): BuiltInLinkPeer {
  const name = String(p?.name ?? '').trim() || 'The other PC'
  const link = String(p?.link ?? '')
  const linked = link === 'ready'
  let reason = ''
  if (!linked) {
    if (link === 'update_needed') reason = versionMismatchLine(name, String(p?.version ?? '').trim(), ours)
    else if (link === 'premium_needed') reason = 'Evani.Link says this needs Premium on both PCs.'
    else if (link === 'asleep') reason = `${name} is asleep.`
    else if (link === 'offline') reason = `${name} is off, or not on the network.`
    // Evani.Link's refusal under Same network only, as a plain line (not the agent's own sentence).
    else if (String(p?.path?.reason ?? '') === NOT_ON_THIS_NETWORK) reason = notOnThisNetworkLine(name)
    else reason = String(p?.path?.reason_text ?? '').trim() || (VERSION_STATES.has(link) ? 'Checking that both PCs run the same Evani.Link…' : 'Trying to reach it…')
  }
  const next = Number(p?.next_attempt_at)
  const seen = Number(p?.last_seen_unix)
  const id = String(p?.id ?? '').toLowerCase()
  return {
    ...(/^[0-9a-f]{64}$/.test(id) ? { id } : {}),
    device: peerDeviceOf(p),
    name,
    linked,
    text: String(p?.link_text ?? (linked ? 'Linked' : 'Not linked')),
    reason,
    ...(link === 'update_needed' ? { mismatch: true } : {}),
    state: link,
    path: linked ? pathWords(p?.path) : '',
    ...(!linked && Number.isFinite(next) && next > 0 ? { nextAttemptAt: next } : {}),
    ...(Number.isFinite(seen) && seen > 0 ? { linkedAt: seen * 1000 } : {})
  }
}

// Evani.Link's path (its API.md section 3, "Path status") in plain words.
export function pathWords(path: any): string {
  switch (String(path?.kind ?? '')) {
    case 'direct_same_network':
      return 'home network, direct'
    case 'direct_internet':
      return 'over the internet, direct'
    case 'direct_this_computer':
      return 'this PC'
    case 'relayed_own':
      return 'through your relay'
  }
  return String(path?.text ?? '').trim()
}

// Settings and the sidebar: Windows has the network marked Public, and nothing lets Evani.Link in on Public networks.
export const publicNetworkLine = (n: LinkPublicNetwork): string =>
  `Windows has marked ${n.name ? `the network “${n.name}”` : 'this network'} as Public, so your other PC can’t reach this one. Switch it to Private in Windows’ network settings.`
export const NETWORK_SETTINGS_BUTTON = 'Open Windows’ network settings'
export const NETWORK_SETTINGS_HELP = 'Pick your network there and set its type to Private. Do this only for your own home network.'
export const PUBLIC_ALLOW_BUTTON = 'Also allow on public networks (this local network only)'
export const PUBLIC_ALLOW_WARNING =
  'Only if you can’t set it to Private. It also lets Evani.Link be reached on other Public networks, such as café or hotel Wi-Fi, by devices on that same network; they still can’t link without pairing. Windows asks for an administrator’s Yes.'
export const UNANSWERED_TITLE = 'Evani.Link on this PC isn’t answering'
export const UNANSWERED_LINE = 'It may be busy. Evani.App keeps checking, and shows the link again as soon as it answers.'

// The gap: Windows calls this network Public and no rule lets Evani.Link in there.
// Evani.App's own check says so, or Evani.Link 0.5.3+ does (firewall.state "blocked_on_network"); 0.4.1 has only ours.
export const BLOCKED_ON_NETWORK = 'blocked_on_network'
export const linkSaysBlocked = (v: BuiltInLinkView): boolean => v.firewall?.state === BLOCKED_ON_NETWORK
export const publicNetworkBlocks = (v: BuiltInLinkView): boolean => v.run === 'running' && ((!!v.publicNetwork && !v.publicNetwork.covered) || linkSaysBlocked(v))
// The network for the plain line: ours (it has the name), else Evani.Link's word alone (no name).
export const blockingNetwork = (v: BuiltInLinkView): LinkPublicNetwork => (v.publicNetwork && !v.publicNetwork.covered ? v.publicNetwork : { name: v.publicNetwork?.name ?? '', covered: false })

// Evani.Link 0.5.3's firewall fields (`active_networks`, `covered_networks`) in plain words, under the Public-network
// line: which kind of network Windows has this PC on, and which kinds Evani.Link's rule lets in. Empty when the agent
// doesn't say (older agents, or it couldn't read them): nothing is made up.
const kinds = (l: string[]): string => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0])
export function firewallNetworksLine(v: BuiltInLinkView): string {
  const fw = v.firewall
  if (!fw?.active?.length) return ''
  const covered = fw.covered?.length ? `lets in only ${kinds(fw.covered)} networks` : 'lets in no network'
  return `Windows has this PC on a ${kinds(fw.active)} network, and Evani.Link’s firewall rule ${covered}.`
}

// The one line Settings and Evani.Live show, and the lines under it.
export function builtInLinkWords(v: BuiltInLinkView): { title: string; lines: string[]; tone: 'good' | 'busy' | 'bad' | 'off' } {
  const lines: string[] = []
  if (v.tookOver && !v.handCopyGone) lines.push('It took over from the Evani.Link you installed by hand: that one is still installed, but no longer starts by itself.')
  switch (v.run) {
    case 'off':
      if (v.sharingOff === 'failed') return { title: 'Evani.Link is off, but sharing may still be on', lines: [SHARING_OFF_FAILED, ...(v.handCopyRunning ? [HAND_COPY_RUNNING] : [])], tone: 'bad' }
      if (v.handCopyRunning) return { title: 'Evani.Link is off in Evani.App, but the copy you installed by hand is running', lines: [HAND_COPY_RUNNING], tone: 'busy' }
      return { title: 'Evani.Link is off', lines: ['Turn it on to link this PC with your other PC on the same network (one mouse and keyboard for both).'], tone: 'off' }
    case 'unsupported':
      return { title: 'Evani.Link isn’t available here', lines: [v.reason || 'This copy of Evani.App doesn’t run Evani.Link.'], tone: 'off' }
    case 'not-built':
      return { title: 'Evani.Link couldn’t be built on this PC', lines: [v.reason || 'This version of Evani.App was built without it.', 'Evani.App works as usual; the next Restart & update tries again.'], tone: 'bad' }
    case 'other-copy':
      return { title: 'The Evani.Link you installed by hand is running', lines: [v.reason || 'Evani.App’s own Evani.Link waits until it stops.', HAND_COPY_NOT_DRIVEN], tone: 'busy' }
    case 'starting':
      return { title: 'Starting Evani.Link…', lines, tone: 'busy' }
    case 'restarting':
      return { title: 'Evani.Link stopped; starting it again…', lines: [v.reason, ...lines].filter(Boolean), tone: 'busy' }
    case 'failing':
      return { title: 'Evani.Link keeps stopping', lines: [v.reason || 'Evani.App tries again every few minutes.', ...lines].filter(Boolean), tone: 'bad' }
  }
  if (v.unanswered) return { title: UNANSWERED_TITLE, lines: [UNANSWERED_LINE, ...lines], tone: 'busy' }
  // Windows blocks the other PC here: said first, whether or not they happen to be linked right now (only this PC can
  // start the link then, so it drops for good once the other PC's address changes).
  if (publicNetworkBlocks(v)) lines.unshift(publicNetworkLine(blockingNetwork(v)), ...(firewallNetworksLine(v) ? [firewallNetworksLine(v)] : []))
  const linked = v.peers.filter((p) => p.linked)
  if (!v.peers.length) return { title: 'Evani.Link is on, not paired with another PC yet', lines, tone: 'busy' }
  if (linked.length) {
    const others = v.peers.filter((p) => !p.linked)
    return { title: `Evani.Link is on: linked to ${linked.map((p) => p.name).join(', ')}`, lines: [...lines, ...others.map((p) => `${p.name}: ${p.reason}`)], tone: 'good' }
  }
  if (v.peers.every((p) => p.mismatch)) return { title: `Evani.Link is on: ${v.peers.map((p) => p.name).join(', ')} has a different version`, lines: [...v.peers.map((p) => p.reason), ...lines].filter(Boolean), tone: 'bad' }
  return { title: `Evani.Link is on, not connected to ${v.peers.map((p) => p.name).join(', ')}`, lines: [...v.peers.map((p) => p.reason), ...lines].filter(Boolean), tone: 'bad' }
}

// Evani.Link's firewall check (GET /v1/status `firewall`) as the button's need: no rule, or only a rule for another
// copy of the program (the one installed by hand, even after it was uninstalled). Evani.Link's own `fix_available`
// says the same; its helper replaces that other copy's rule, never adds a second one.
export function firewallNeedsFix(v: BuiltInLinkView): boolean {
  // "blocked on this network": the plain rule is there and adding it again changes nothing; the Public-network rows
  // (publicNetworkBlocks) offer the fix instead
  return v.run === 'running' && !!v.firewall && !linkSaysBlocked(v) && (v.firewall.fix || v.firewall.state === 'missing' || v.firewall.state === 'other_copy')
}

// Settings' note on the Evani.Link installed by hand: what the switch does with it, or that there is none.
export function handCopyNote(v: BuiltInLinkView): string {
  if (v.handCopyGone) return 'It keeps Evani.Link’s own settings on this PC, so the pairing you set up earlier carries over. Turn the switch off to stop Evani.Link on this PC.'
  return 'It uses the same settings as the Evani.Link you installed by hand, so your pairing carries over. That copy stays installed; while this switch is on it no longer starts by itself. Turn the switch off to go back to it.'
}

// The program a Windows start-up command runs ('"C:\…\evani-link-agent.exe" --autostart' → the path), or null.
export function startupProgram(command: string | null | undefined): string | null {
  const c = String(command ?? '').trim()
  if (!c) return null
  const m = /^"([^"]+)"/.exec(c) ?? /^(\S+)/.exec(c)
  return m ? m[1] : null
}

// Switching the built-in Evani.Link off gives the copy installed by hand its start at sign-in back, from the record
// kept at the take-over. Only when that copy is still there: its start-up entry still exists and names a program on
// disk. Uninstalled (the entry is gone) or its program missing: nothing is switched back on and nothing is started;
// the record is dropped either way.
export function handBackPlan(
  record: { run?: string | null; approvedBefore?: string | null } | null,
  runNow: string | null,
  exists: (file: string) => boolean
): { approved: 'restore' | 'delete' | 'leave'; start: string | null } {
  if (!record || !runNow) return { approved: 'leave', start: null }
  const exe = startupProgram(runNow)
  if (!exe || !exists(exe)) return { approved: 'leave', start: null }
  const restore = !!record.approvedBefore && /^[0-9A-F]+$/i.test(record.approvedBefore)
  return { approved: restore ? 'restore' : 'delete', start: exe }
}

// The quick switch at the top of the sidebar (components/LinkQuickSwitch.tsx): shown only once Evani.Link has been set
// up on this PC, and only where it can be switched at all (not in a test copy, not when this Evani.App carries none).
// It drives the same switch as Settings › Evani Plus (linkAgent:setEnabled), so the two always show the same state.
export function quickSwitchShown(v: BuiltInLinkView | null | undefined): boolean {
  return !!v && v.setUp === true && v.run !== 'unsupported' && v.run !== 'not-built'
}

// What the left bar shows of Evani.Link (the owner, 22 Nov 2026, with his picture of the pair prompt and the "Use Remote
// Computer's Resources" card: "this should not show if Evani.link is off and if no PC is connected then nothing of
// Evani.link should show in the left bar"): all of it (the box, the pair prompt, the resources card, the status rows)
// only while Evani.Link is switched on, running, and at least one paired PC is linked right now. Otherwise none of it.
// The way to switch it on and pair a PC stays Settings › Evani Plus › Evani.Link (LinkAgentSettings.tsx), which always
// shows. An agent that has stopped answering counts as not connected: its peers are only the last ones it gave.
export function linkSidebarShown(v: BuiltInLinkView | null | undefined): boolean {
  return !!v && quickSwitchShown(v) && v.enabled && v.run === 'running' && !v.unanswered && v.peers.some((p) => p.linked)
}

export const QUICK_SWITCH_LABEL = 'Evani.Link'

// What the quick switch says: its name, on or off, and the tooltip.
export function quickSwitchWords(v: BuiltInLinkView): { label: string; state: 'On' | 'Off'; title: string } {
  const on = v.enabled
  const w = builtInLinkWords(v)
  return {
    label: QUICK_SWITCH_LABEL,
    state: on ? 'On' : 'Off',
    title: `Evani.Link: ${on ? 'on' : 'off'}. Click to switch it ${on ? 'off' : 'on'}; the same switch as Settings › Evani Plus.\n${w.title}`
  }
}

// The sidebar switch's second line (the owner, 2026-11-18, of the switch above EVANI AI: "I want to see in here if we
// are connected"): the live link, from the same view as the Evani Plus card, so the two always agree. null: nothing to
// say (switched off, or not running here). `nowMs` counts "Reconnecting in N s" down to Evani.Link's next try.
export interface LinkConnectionWords {
  text: string
  tone: 'good' | 'busy' | 'bad'
  title: string
}

const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const sinceWords = (ms: number | undefined, nowMs: number): string => {
  if (!ms) return ''
  const sameDay = new Date(ms).toDateString() === new Date(nowMs).toDateString()
  return sameDay ? clock(ms) : `${new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${clock(ms)}`
}
const RETRYING = new Set(['connecting', 'authenticating', 'checking_version', 'checking_premium', 'reconnecting'])

export function linkConnectionWords(v: BuiltInLinkView | null | undefined, nowMs: number): LinkConnectionWords | null {
  if (!v || !v.enabled) return null
  switch (v.run) {
    case 'off':
    case 'unsupported':
    case 'not-built':
      return null
    case 'starting':
    case 'restarting':
      return { text: 'Starting…', tone: 'busy', title: builtInLinkWords(v).title }
    case 'failing':
      return { text: 'Not running', tone: 'bad', title: builtInLinkWords(v).title }
    case 'other-copy':
      return { text: 'Run by the other copy', tone: 'busy', title: builtInLinkWords(v).title }
  }
  const blocked = publicNetworkBlocks(v) ? `\n${publicNetworkLine(blockingNetwork(v))}` : ''
  if (v.unanswered) return { text: 'Not answering', tone: 'busy', title: `${UNANSWERED_TITLE}. ${UNANSWERED_LINE}` }
  if (!v.peers.length) return { text: 'Not paired yet', tone: 'busy', title: 'Evani.Link is on, not paired with another PC yet. Settings › Evani Plus › Link my other PC.' }
  const linked = v.peers.filter((p) => p.linked)
  if (linked.length) {
    const how = linked.map((p) => `${p.name}: ${p.path || 'linked'}${p.linkedAt ? `, linked since ${sinceWords(p.linkedAt, nowMs)}` : ''}`).join('\n')
    return { text: `Connected to ${linked.map((p) => p.name).join(', ')}`, tone: 'good', title: `${how}${blocked}` }
  }
  const names = v.peers.map((p) => p.name).join(', ')
  const last = v.peers
    .map((p) => p.linkedAt ?? 0)
    .filter(Boolean)
    .sort((a, b) => b - a)[0]
  const lastLine = last ? `\nLast linked ${sinceWords(last, nowMs)}.` : ''
  const reasons = v.peers.map((p) => `${p.name}: ${p.reason}`).join('\n')
  if (v.peers.every((p) => p.mismatch)) return { text: 'Update needed', tone: 'bad', title: `${reasons}${lastLine}` }
  const next = v.peers
    .map((p) => p.nextAttemptAt ?? 0)
    .filter((t) => t > nowMs)
    .sort((a, b) => a - b)[0]
  if (next) return { text: `Reconnecting in ${Math.max(1, Math.ceil((next - nowMs) / 1000))} s`, tone: 'busy', title: `Not connected to ${names} now.\n${reasons}${lastLine}${blocked}` }
  if (v.peers.some((p) => RETRYING.has(p.state ?? ''))) return { text: 'Reconnecting…', tone: 'busy', title: `Not connected to ${names} now.\n${reasons}${lastLine}${blocked}` }
  return { text: 'Not connected', tone: 'bad', title: `${reasons}${lastLine}${blocked}` }
}

export const FIREWALL_BUTTON ='Allow Evani.Link through Windows’ firewall'
export const FIREWALL_HELP = 'So your other PC can reach this one directly. Windows asks you once for an administrator’s Yes; it lasts through every update.'
