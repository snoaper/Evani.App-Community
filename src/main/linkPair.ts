// "Link my other PC" wired in (the logic is in linkPairCore.ts; the words in src/shared/linkPair.ts).
//
// Who can start, join or confirm a pairing: only Evani.App's own window, from its top frame (Settings ›
// Computer & browser › Evani.Link), never a web page, a custom tab, an App Studio pane, a helper or another
// project: these requests are answered only for that sender (linkPairCore.ts senderAllowed: fromOwnWindow, and
// a frame with no parent; it holds under Electron and under the Rust shell's stand-in alike,
// tests/linkPairWiring.test.mjs), no tool, MCP route, custom-tab ability or phone request reaches them, and the
// window takes no pairing id, so it can only act on the one pairing its own button started.
//
// What a script in the window can and can't do: the window's own buttons ask only on a real click (the browser's
// user activation), but a script running in the main page could still call these requests itself: open the screen,
// show a code (and read it), type a code, cancel. It can't give the last Yes: confirming a pairing, switching the
// shared mouse and keyboard on and letting a PC use this one each wait for a Windows box from this process (ask)
// that only the person at the PC can press. A fully taken-over main page can do everything else that page can do
// anyway (it already reaches sessions and settings).
//
// The agent's token is read here, in the main process, and handed straight to the checked client
// (scripts/linkPipe.mjs); it never reaches the window, a log or an error. Every request is checked on its own
// connection before a byte is sent (API.md 1.3): the pipe opened so its server can't act as us, its server the
// agent's pid from api-endpoint.json (and its fresh heartbeat), evani-link-agent.exe, run by this user. After the
// agent restarts (another pid) the next request is refused before anything is sent and the pairing ends.

import { app, BrowserWindow, dialog, ipcMain, Notification, type WebContents } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { agentCheckProblem, LinkPairFlow, oneBoxAtATime, pairingBlock, pairingEnabled, wireOwnWindowHandlers, wirePairHandlers, type PairClient } from './linkPairCore'
import { LinkSetupFlow, knownPcsStore, reachChoiceStore, setupHandlers } from './linkSetupCore'
import { initJobsGate, jobsGate, jobsRefusedBy, jobsSwitchOffered, jobsSwitchShownOn, onJobsGateChange, setJobsGate } from './linkJobsGate'
import { linkSharpOn, setLinkSharp } from './linkSharpCore'
import { linkSharp, linkStopDevice } from './liveLink'
import { linkLookClose, linkLookOpen, linkLooking } from './linkView'
import type { LinkSetupView } from '../shared/linkSetup'
import { beatIsFresh, heartbeatFile, parseHeartbeat } from './linkAgentCore'
import { linkConfigDir, makeLinkApi, readLinkEndpoint, type LinkEndpoint } from './liveLinkCore'
import { MicListener } from './linkMicCore'
import { linkSharingForget, linkSharingRestoring, onLinkAgentRunning, setLinkRestoreGate, view as linkAgentView } from './linkAgent'
import { fromOwnWindow, headless, registeredChannels } from './health'
import { PeripheralsFlow } from './linkPeripheralsCore'
import { makeSyncLink, type LinkCall } from './syncLinkCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import { getClient } from './evaniPlatform'
import { PERIPHERALS_CHANNEL } from '../shared/linkPeripherals'
import { UPDATE_CHANNEL, UpdateLinkFlow } from './pcSyncLinkCore'
import { pcSyncBuild, pcSyncHeard, setPcSyncLink } from './pcSync'
import os from 'node:os'
import { AGENT_EXE, createPipeHelper, makeCheckedClient } from '../../scripts/linkPipe.mjs'
import { ownerBoxOptions, ownerBoxSaidYes, type LinkPairProblem, type LinkPairView, type OwnerQuestion } from '../shared/linkPair'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

let log: (line: string) => void = () => {}
const pipes = createPipeHelper()
// Allow peripherals' own line to the agent (linkPeripheralsCore.ts): one shared line takes one call at a time, so the
// switch waited behind the card's checks, and a call the agent doesn't answer held everything 15 s (measured, 19 Nov
// 2026: 5-7 ms for a whole switch when every call answers, 16.8 s with one that doesn't). Its own line, with 5 s a call,
// keeps the switch within its 15 s even then; its background checks every 3 s keep it started.
const periphPipes = createPipeHelper({ timeoutMs: 5_000 })

// The agent named by its own files, with a client that checks it on every request.
async function connect(helper: ReturnType<typeof createPipeHelper> = pipes): Promise<PairClient | { problem: LinkPairProblem; why: string }> {
  const dir = linkConfigDir()
  const ep: LinkEndpoint | null = readLinkEndpoint(dir, (f) => fs.readFileSync(f, 'utf8'))
  if (!ep) return { problem: 'not-running', why: 'no api-endpoint.json or api-token' }
  let hbPid: number | null = null
  try {
    const hb = parseHeartbeat(await fs.promises.readFile(heartbeatFile(dir), 'utf8'))
    if (hb && beatIsFresh(hb, Date.now()) && alive(hb.pid)) hbPid = hb.pid
  } catch {}
  const why = agentCheckProblem(ep, hbPid)
  if (why) return { problem: 'not-running', why }
  return makeCheckedClient({ address: ep.address, token: ep.token, pid: ep.pid }, helper, AGENT_EXE)
}

let ui: WebContents | null = null // the window that opened the screen: the only one told about changes

// The Windows box: modal to Evani.App's window when there is one. No is the first button, so it is the default under
// both shells (the Rust shell's box always defaults to the first button); only "Yes" (the second) counts
// (ownerBoxOptions, tests/linkPair.test.mjs "the box's default is No").
// One box at a time for pairing and the setup card's switches together: a second ask while one is up is a No
// (oneBoxAtATime, linkPairCore.ts; tested there).
const ask = oneBoxAtATime((q) => askNow(q))
async function askNow(q: OwnerQuestion): Promise<boolean> {
  const options = ownerBoxOptions(q)
  let win: BrowserWindow | null = null
  try {
    win = ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null
  } catch {}
  const r = win && typeof (win as { isDestroyed?: unknown }).isDestroyed === 'function' && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
  return ownerBoxSaidYes(r)
}

const flow = new LinkPairFlow({
  enabled: () => pairingEnabled(linkAgentView()),
  blocked: () => pairingBlock(linkAgentView()),
  connect,
  ask,
  now: () => Date.now(),
  log: (l) => log(l),
  changed: (v: LinkPairView) => {
    if (ui && !ui.isDestroyed()) ui.send('linkPair:changed', v)
  },
  // A new link starts with everything off (linkSetupCore.ts newLink), a second guard after "Linked".
  linked: () => void setup.newLink().catch(() => {}),
  // ... and first, before this PC's Yes goes out: the jobs gate closed and read back (security review M1).
  closeJobs: () => setJobsGate(false, []).on === false && jobsGate().on === false,
  // No pairing starts while the setup card is switching something on (security review S1), nor while Evani.Link's
  // switch puts the shared mouse and keyboard back (linkAgent.ts, the put-back's security review S3).
  setupBusy: () => setup.switchingOn() || linkSharingRestoring()
})

// "Allow peripherals" (linkPeripheralsCore.ts): one switch, mirrored on the other PC over Evani.Link's app messages
// (channel evani.peripherals, as Sync with… uses evani.sync), the same agent check and the same Windows box.
const agentCall: LinkCall = {
  async call(method, route, body) {
    const c = await connect(periphPipes)
    if (typeof (c as PairClient)?.call !== 'function') throw { status: 0, code: 'not_running', message: '' }
    return (c as PairClient).call(method, route, body)
  }
}
// A hash of the Evani account, never the id itself: the two PCs compare it (as Sync with… does, with its own salt).
const accountHash = (): string => {
  let id = ''
  try {
    id = String(getClient().signedInUserId() ?? '')
  } catch {}
  return id ? createHash('sha256').update(`evani-peripherals-account
${id}`).digest('hex').slice(0, 32) : ''
}
const periphFile = () => path.join(app.getPath('userData'), 'evani-link', 'peripherals.json')
// The notice on this PC (the other PC raises its own from its applied change), as the two-PC sync's notices.
function periphToast(body: string): void {
  if (headless || !Notification.isSupported()) return
  try {
    new Notification({ title: 'Evani.Link', body }).show()
  } catch {}
}
// The other PC's microphone, heard here only on the owner's Listen while Allow peripherals is on (linkMicCore.ts). The
// stream needs the full token, so it uses this PC's agent only after the same check as every other call (its heartbeat
// and its program), and the sound goes only to the window that opened the card (renderer/src/linkMicPlayer.ts).
const mic = new MicListener({
  api: async () => {
    const dir = linkConfigDir()
    const ep = readLinkEndpoint(dir, (f) => fs.readFileSync(f, 'utf8'))
    if (!ep) return null
    let hbPid: number | null = null
    try {
      const hb = parseHeartbeat(await fs.promises.readFile(heartbeatFile(dir), 'utf8'))
      if (hb && beatIsFresh(hb, Date.now()) && alive(hb.pid)) hbPid = hb.pid
    } catch {}
    return agentCheckProblem(ep, hbPid) ? null : makeLinkApi(ep)
  },
  play: (m) => {
    if (ui && !ui.isDestroyed()) ui.send('linkMic:play', m)
  },
  changed: () => void setup.peripheralsChanged(),
  log: (l) => log(l)
})
app.on('before-quit', () => mic.stop(''))

const periph = new PeripheralsFlow({
  mic,
  client: async () => {
    if (!pairingEnabled(linkAgentView())) return null
    const c = await connect(periphPipes).catch(() => null)
    return typeof (c as PairClient)?.call === 'function' ? (c as PairClient) : null
  },
  link: makeSyncLink(agentCall, linkConfigDir(), PERIPHERALS_CHANNEL),
  account: accountHash,
  store: {
    read: () => {
      try {
        return JSON.parse(fs.readFileSync(periphFile(), 'utf8'))
      } catch {
        return null
      }
    },
    write: (s) => {
      fs.mkdirSync(path.dirname(periphFile()), { recursive: true })
      writeFileAtomicSync(periphFile(), JSON.stringify(s))
    }
  },
  ask,
  pairing: () => flow.underWay(),
  notify: periphToast,
  log: (l) => log(l),
  now: () => Date.now(),
  newId: () => randomBytes(16).toString('hex'),
  changed: () => void setup.peripheralsChanged()
})

// Updates keep both PCs in step (pcSyncLinkCore.ts; the owner, 2026-11-19): the two-PC sync tells the linked PC at once
// when it sent a new version to GitHub, is updating to match, is done, chose Later or gave up, on its own channel
// "evani.update". A message only starts the same GitHub check or raises a notice; without Evani.Link the GitHub check
// each minute (pcSync.ts) still finds the new version. Each time a PC's link comes up they tell each other the build
// they run (greet, below), so a PC that was off finds the gap on its first link. Only with PCs Evani.Link reports as
// signed in to the same Evani account (its verified proof); others are neither told nor heard.
const updates = new UpdateLinkFlow({
  link: makeSyncLink(agentCall, linkConfigDir(), UPDATE_CHANNEL),
  name: () => os.hostname(),
  now: () => Date.now(),
  newId: () => randomBytes(16).toString('hex'),
  log: (l) => log(`[two-pc sync] ${l}`),
  heard: (m, from) => pcSyncHeard(m, from),
  myBuild: () => pcSyncBuild()
})
setPcSyncLink((news) => (pairingEnabled(linkAgentView()) ? updates.announce(news) : Promise.resolve(0)))

// The setup card's switches (screen, jobs, Evani.Link's own jobs, unlink, reach): the same agent check, the same box.
const setup = new LinkSetupFlow({
  enabled: () => pairingEnabled(linkAgentView()),
  connect,
  ask,
  log: (l) => log(l),
  changed: (v: LinkSetupView) => {
    if (ui && !ui.isDestroyed()) ui.send('linkSetup:changed', v)
  },
  gate: { offered: jobsSwitchOffered, read: jobsGate, write: setJobsGate, shown: jobsSwitchShownOn, refusedBy: jobsRefusedBy },
  // The sharper picture, one setting for the whole link (linkSharpCore.ts): saved, then asked of the watches at once.
  sharp: {
    read: linkSharpOn,
    write: (on) => {
      setLinkSharp(on)
      linkSharp(on)
      return linkSharpOn()
    }
  },
  // "Look at it" (linkView.ts): the other PC's screen inside this window, look only.
  look: { open: linkLookOpen, close: linkLookClose, looking: linkLooking },
  // Unlinking a PC stops the Live tab's capture and preview of its screen (security review S2).
  stopSource: linkStopDevice,
  // No switch-on while a pairing is under way; a paired PC Evani.App hasn't seen is a new link (security review M1).
  pairing: () => flow.underWay(),
  known: knownPcsStore(path.join(app.getPath('userData'), 'evani-link', 'known-pcs.json')),
  // The owner's pick, Same network only (the default, REPO-35) or Over the internet: kept by Evani.App, set on the agent.
  reachChoice: reachChoiceStore(path.join(app.getPath('userData'), 'evani-link', 'reach.json')),
  // An unlinked PC leaves the note of what was shared before the switch went off (the put-back's security review S4).
  unlinked: (id) => linkSharingForget(id),
  peripherals: periph
})

// Allow peripherals runs while Evani.Link does, card open or not: messages every 3 s, who is linked every 10 s.
let periphTimer: ReturnType<typeof setInterval> | null = null
function startPeripherals(): void {
  if (headless || periphTimer) return
  let busy = false
  let n = 0
  periphTimer = setInterval(() => {
    if (busy || !pairingEnabled(linkAgentView())) return
    busy = true
    void (async () => {
      try {
        const k = n++
        if (k % 3 === 0) await periph.tick()
        await periph.poll(0)
        // The build exchange (pcSyncLinkCore.ts greet): a PC whose link came up since the last look gets this PC's build.
        if (k % 3 === 1) await updates.greet()
        await updates.poll(0)
      } catch {
      } finally {
        busy = false
      }
    })()
  }, 3000)
  periphTimer.unref?.()
}

// The window that asked: told about changes; when its page reloads, crashes or goes, a pairing under way ends.
function seen(sender: WebContents): void {
  if (ui === sender) return
  ui = sender
  const gone = () => {
    if (ui === sender) void flow.close()
  }
  sender.on('did-finish-load', gone)
  sender.on('render-process-gone', gone)
  sender.once('destroyed', () => {
    gone()
    if (ui === sender) ui = null
  })
}

export function registerLinkPairHandlers(o: { log: (line: string) => void }): void {
  log = o.log
  try {
    initJobsGate(path.join(app.getPath('userData'), 'evani-link', 'jobs-from-other-pcs.json'), () => pairingEnabled(linkAgentView()))
  } catch {}
  // Sync with… heard whether a linked PC takes jobs from this one, or a project's sync changed: the jobs row again.
  onJobsGateChange((why) => {
    if (why === 'peers') setup.jobsChanged()
  })
  wirePairHandlers(ipcMain, flow, { ownWindow: fromOwnWindow, seen, registered: (c) => registeredChannels.add(c) })
  wireOwnWindowHandlers(ipcMain, setupHandlers(setup), { ownWindow: fromOwnWindow, seen, registered: (c) => registeredChannels.add(c) })
  // "Same network only" once, the first time Evani.App sees an agent with link_scope, card open or not (S3).
  // Evani.Link started: Allow peripherals puts back what it switches off at every start (screen sharing).
  onLinkAgentRunning(() => {
    void setup.firstSight().catch(() => {})
    void periph.reapply().catch(() => {})
  })
  app.whenReady().then(startPeripherals, () => {})
  // Evani.Link's switch puts the shared mouse and keyboard back only with no pairing under way or being started, and
  // once "Same network only" is settled (the put-back's security review S3, S5).
  setLinkRestoreGate(async () => {
    if (flow.underWay()) return { ok: false, why: 'a pairing is under way' }
    if (!(await setup.reachSettled())) return { ok: false, why: '“Same network only” isn’t settled yet' }
    if (flow.underWay()) return { ok: false, why: 'a pairing is under way' }
    return { ok: true }
  })
}

// A real Quit: a pairing still under way is cancelled (its DELETE goes out at once; the built-in agent is asked to
// stop right after, which ends any pairing too).
export function linkPairOnQuit(): void {
  if (periphTimer) clearInterval(periphTimer)
  periphTimer = null
  periphPipes.stop()
  if (flow.isLive()) void flow.close()
}
