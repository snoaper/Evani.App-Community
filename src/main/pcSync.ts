// Two PCs, one Evani.App version: the wiring (the rules and the git steps are pcSyncCore.ts; docs/two-pcs.md).
//
// Only in a self-built Evani.App (shellSelfBuild.ts) whose folder has the sync switched on (git config
// evani.twopcsync, set by scripts/two-pc-sync.mjs or the switch in Settings › Updates). Never in a test copy, the
// side-by-side fallback or a downloaded install. It checks:
//   - once Evani.App counts as healthy after it opens (and so right after every Restart & update: that is when a
//     PC that just updated leads, pushing its new commit);
//   - every hour;
//   - whenever the shared copy's head moves: a light `git ls-remote` each minute (one small request, nothing
//     downloaded; the other PC's push is the notice).
// Following starts the same Restart & update as its Restart now button (pauseControl.beginUpdate): it builds and
// test-starts first while everything keeps running, restarts straight away (REPO-16), and rolls back on failure.
// When this PC has work of its own too, that same Restart & update puts both PCs' work together first (catch-up).
// An update the owner didn't start never gets in his way (pcSyncCore.ts followHoldWhy / restartHoldWhy): not while he
// streams live, has a restart question open or said Later, and its restart waits until he has left the PC alone for a
// couple of minutes. Over Evani.Link the PCs tell each other at once (pcSyncLinkCore.ts, wired in linkPair.ts), so both
// show it ("EXAMPLE-LAPTOP is updating to match this PC"); without Link the minute's GitHub check finds it all the same.
// Each time a link comes up the PCs also tell each other the build they run ("hello", or "updated" right after an
// update), so a PC that was off finds the gap on its first link; the one behind runs this same check (PeerBuildWatch).

import { app, Notification, powerMonitor } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as chat from './chat'
import { headless, whenHealthy } from './health'
import { isSideBySide } from './sideBySide'
import { inShell, selfBuilt, updateSourceDir } from './shellSelfBuild'
import { appendUpdateLog, buildInfo, fullUpdateRunning, isVibeDeckFolder } from './update'
import { beginUpdate, onUpdateBegun, onUpdateCancelled, pauseState, setShipHooks } from './pauseControl'
import { restartConfirm } from './restartConfirmCore'
import { liveStreamOnAir } from './liveStream'
import { PeerBuildWatch, type MyBuild, type UpdateMessage, type UpdateNews } from './pcSyncLinkCore'
import { stageStampFile, type PreparedStage } from './updateStageCore'
import { pipelineView, setPipelineView, setShipView, shipView } from './pcSyncShipState'
import { stagingNow } from './updateStage'
import { liveUpdateRunning } from './liveUpdate'
import { getState } from './store'
import { redactSecrets } from './secretRedact'
import { gitRunIn } from './git'
import { killTreeSync } from './killTree'
import { existsIn, githubPrivacy, spawnAudit } from './shipDepsCore'
import { looseChanges, privacyLogLine, runShipPipeline, stageLines, type PipelineResult, type PrivacyAnswer } from './shipPipelineCore'
import { failedLine, pendingSteps, STAGE_LABELS, waitLine, type ShipPipelineView, type ShipPlan } from '../shared/shipPipeline'
import {
  CONFIG_ON,
  HOUR_MS,
  LATER_HOLD_MS,
  RESTART_HOLD_RETRY_MS,
  WATCH_MS,
  buildNumberOf,
  catchUp,
  decideSync,
  follow,
  followHoldWhy,
  mergeChecksWhy,
  lead,
  prepareShip,
  privacyFrom,
  readConfig,
  readFacts,
  relation,
  remoteHeadNow,
  remoteUrlProblem,
  repoOf,
  resolve,
  restartHoldWhy,
  safeGit,
  ship,
  shipRetryDelay,
  type ActOutcome,
  type GitRun,
  type LastFollow,
  type PrepOutcome,
  type ShipDeps,
  type ShipOutcome,
  type SyncAction,
  type SyncDeps,
  type SyncFacts
} from './pcSyncCore'
import {
  FOLLOW_TOAST,
  caughtUpNotice,
  followHoldWords,
  followNotice,
  gaveUpWords,
  peerNotice,
  phaseLine,
  restartHoldLine,
  shipLine,
  stopText,
  type FollowHold,
  type PcSyncView,
  type ShipView,
  type SyncPhase,
  type SyncStopReason
} from '../shared/pcSync'

const stateFile = () => path.join(app.getPath('userData'), 'update', 'pc-sync.json')

interface Saved {
  lastFollow?: LastFollow | null
  laterUntil?: number // he cancelled a follow: none by itself before then
  // A follow this PC started by itself, under way (its Restart & update builds, sends, waits to restart): what it
  // follows, whether the owner asked for it (Check now), whether it puts both PCs' work together.
  auto?: { target: string; at: number; manual?: boolean; merge?: boolean } | null
  lastCard?: string // the last stop card's key: the same stop isn't carded twice
  // The commit of the build this PC last ran (myBuild): a start on another one has just finished an update, so its first
  // greeting to each linked PC says "updated" (pcSyncLinkCore.ts). Kept when the rest is cleared.
  ranBuild?: string
}

function readSaved(): Saved {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as Saved
  } catch {
    return {}
  }
}

function writeSaved(s: Saved): void {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2))
  } catch {
    // Only stops a repeat card or a second try of the same version.
  }
}

// git in Evani.App's folder: never a prompt or a sign-in window in the background (Git Credential Manager answers
// from what it already holds, or the step fails and says so).
const rawGit: GitRun = (args) => gitRunIn(updateSourceDir(), args, args[0] === 'push' ? 5 * 60_000 : 90_000)
const git = safeGit(rawGit)

// The push audit in its own process (scripts/pushAudit.mjs), so a big range never holds Evani.App up.
// `shared`: the shared copy's head; a newer version of a file its history holds passes the path rules (REPO-26).
// The same deps as `npm run update:ship` (shipDepsCore.ts).
const audit = (range: string, shared?: string | null): Promise<string[]> => spawnAudit(updateSourceDir(), process.execPath)(range, shared)

// GitHub's answer with no sign-in sent: a private repo is "not found". Every answer is logged with its limit details.
async function privacy(url: string): Promise<PrivacyAnswer> {
  const a = await githubPrivacy(url)
  log(privacyLogLine(a))
  return a
}
const isPrivate = async (url: string): Promise<boolean | null> => (await privacy(url)).private

const ownProject = () => getState().projects.find((p) => isVibeDeckFolder(p.path)) ?? null

function busyNow(): string | undefined {
  if (fullUpdateRunning()) return 'an update is running'
  if (stagingNow()) return 'a new version is being built'
  if (liveUpdateRunning()) return 'the window is being updated'
  const phase = pauseState().phase
  if (phase !== 'none') return 'Evani.App is pausing or updating'
  if (shipping || shipView()?.phase === 'waiting') return 'Restart & update is sending this version first'
  return undefined
}

// ---- Not in the owner's way (pcSyncCore.ts followHoldWhy / restartHoldWhy) ----

// His own holds on following by itself (REPO-26 (5)): what followHoldWhy needs, read from this PC now. A Later is the
// newer of restartConfirm's last one and the one saved when he cancelled a follow.
function ownerHold(): FollowHold | undefined {
  let onAir = false
  try {
    onAir = liveStreamOnAir()
  } catch {
    // No Live tab here: nothing on air.
  }
  const said = restartConfirm.lastLaterAt()
  const laterUntil = Math.max(readSaved().laterUntil ?? 0, said ? said + LATER_HOLD_MS : 0)
  return followHoldWhy({ onAir, asked: !!restartConfirm.pending(), laterUntil, now: Date.now() })
}

// Seconds since the last keyboard or mouse input on this PC, as ms (null: Windows couldn't say).
function idleMs(): number | null {
  try {
    const s = powerMonitor.getSystemIdleTime()
    return Number.isFinite(s) && s >= 0 ? s * 1000 : null
  } catch {
    return null
  }
}

// A follow this PC started by itself and the restart it is about to make: wait while he streams or uses the PC.
function restartHoldNow(): ReturnType<typeof restartHoldWhy> {
  const auto = readSaved().auto
  if (!auto) return undefined
  let onAir = false
  try {
    onAir = liveStreamOnAir()
  } catch {}
  return restartHoldWhy({ onAir, idleMs: idleMs(), manual: !!auto.manual })
}

// ---- Evani.Link: the PCs tell each other at once (pcSyncLinkCore.ts; linkPair.ts sets the sender) ----

let linkTell: ((news: UpdateNews) => Promise<number>) | null = null
export function setPcSyncLink(tell: ((news: UpdateNews) => Promise<number>) | null): void {
  linkTell = tell
}
// No Evani.Link (off, not linked, another Evani.Link version): nothing is said; the GitHub check still runs.
function tellOther(news: UpdateNews): void {
  if (!linkTell) return
  void linkTell(news).catch(() => 0)
}
let otherName = '' // the other PC's name, from its last message over Evani.Link ('' = "Your other PC")

// "sent", "hello" and "updated" (pcSyncLinkCore.ts PeerBuildWatch): when the other PC's build is one this PC's doesn't
// hold, this PC's own check runs once for that pair of builds; the same or an older build does nothing. The check is the
// minute's own (GitHub decides; a follow is this PC's own Restart & update with every usual check, no card).
const peerWatch = new PeerBuildWatch({
  installed: () => buildInfo()?.commit ?? null,
  relate: (mine, theirs) => relation(git, mine, theirs),
  check: () => void setTimeout(() => void checkPcSync().catch(() => {}), 3000).unref?.(),
  log: (l) => log(`Evani.Link: ${l}`),
  now: () => Date.now()
})

// This PC's build, for the greeting each linked PC gets when its link comes up (linkPair.ts sets it on the flow).
// `fresh` for the whole of a start on a build this PC hadn't run before: an update has just finished here.
let freshBuild: boolean | null = null
export function pcSyncBuild(): MyBuild | null {
  if (!syncAvailableHere()) return null
  const b = buildInfo()
  if (!b?.commit || !/^[0-9a-f]{40}$/.test(b.commit)) return null
  if (freshBuild === null) {
    const saved = readSaved()
    freshBuild = !!saved.ranBuild && saved.ranBuild !== b.commit
    if (saved.ranBuild !== b.commit) writeSaved({ ...saved, ranBuild: b.commit })
  }
  return { commit: b.commit, build: typeof b.count === 'number' && b.count > 0 ? b.count : null, fresh: freshBuild }
}

// A message from the other PC over Evani.Link (only from a PC that passed Evani.Link's same-account check:
// pcSyncLinkCore.ts). "sent", "hello" and "updated" can only start the same GitHub check the minute's watch would make;
// the rest only raise a notice of fixed words. A commit it names is never fetched, merged or built.
export function pcSyncHeard(m: UpdateMessage, from: string): void {
  if (from) otherName = from
  if (!syncAvailableHere()) return
  log(`Evani.Link: ${from || 'the other PC'} says ${m.kind}${m.build ? ` (build ${m.build})` : ''}${m.why ? `, ${m.why}` : ''}`)
  switch (m.kind) {
    case 'sent':
    case 'hello':
    case 'updated':
      void peerWatch.heard(m, from).catch(() => {})
      return
    case 'gave-up': {
      const text = peerNotice('gave-up', from, { why: gaveUpWords(m.why) })
      notice(text, 'error')
      toast(text)
      return
    }
    default: {
      const text = peerNotice(m.kind, from, { build: m.build })
      notice(text, 'info')
      toast(text)
    }
  }
}

// What the PC that follows says it couldn't do, for the other PC's notice.
function gaveUpWhy(reason: string): string {
  return ['merge-conflict', 'merge-checks', 'uncommitted', 'audit'].includes(reason) ? reason : 'failed'
}

// A follow this PC started by itself ended without its restart: say so once (the window or the card already did here),
// remember how it went so the same version isn't tried again by itself, and tell the other PC.
function autoEnded(reason: string, outcome: LastFollow['outcome']): void {
  const saved = readSaved()
  if (!saved.auto) return
  const target = saved.auto.target
  // No connection just then: nothing went wrong with the version itself, so the next check simply tries again.
  if (reason === 'offline') {
    writeSaved({ ...saved, auto: null, lastFollow: null })
    log(`The follow of ${target.slice(0, 8)} couldn't reach GitHub; it tries again at the next check`)
    return
  }
  writeSaved({ ...saved, auto: null, lastFollow: { target, at: saved.lastFollow?.at ?? Date.now(), outcome, reported: true } })
  log(`The follow of ${target.slice(0, 8)} stopped (${reason}); it isn't tried again by itself (Check now does)`)
  tellOther({ kind: 'gave-up', commit: target, why: gaveUpWhy(reason) })
}

// His Cancel while this PC follows by itself counts as Later (REPO-26 (5)): saved as laterUntil; the other PC is told.
let autoStarting = false
onUpdateCancelled(() => {
  const saved = readSaved()
  if (!saved.auto) return
  writeSaved({ ...saved, auto: null, lastFollow: null, laterUntil: Date.now() + LATER_HOLD_MS })
  log(`Cancelled by the owner while following ${saved.auto.target.slice(0, 8)}: taken as Later (it follows by itself again in ${Math.round(LATER_HOLD_MS / 3_600_000)} h, or on Check now)`)
  notice('OK: this PC stays on the version it has for now. It updates to match your other PC by itself in a couple of hours, or press Check now in Settings › Updates.', 'info')
  tellOther({ kind: 'later', commit: saved.auto.target })
})
// He (or the orchestrator's card he answered) started an update himself while a follow was under way: it is his now,
// so its restart doesn't wait for him to leave the PC alone (a live stream still holds it).
onUpdateBegun(() => {
  if (autoStarting) return
  const saved = readSaved()
  if (saved.auto && !saved.auto.manual) writeSaved({ ...saved, auto: { ...saved.auto, manual: true } })
})

// Not here: a test copy, the old app opened as a fallback, a downloaded install, or Electron run from the folder.
export function syncAvailableHere(): boolean {
  return false // Private checkout sync stays disabled.
}

let view: PcSyncView | null = null
let running: Promise<PcSyncView> | null = null
let knownRemote: string | null = null

function stamp(): PcSyncView['build'] {
  const b = buildInfo()
  return b?.short ? { short: b.short, subject: b.subject, builtAt: b.builtAt, dirty: !!b.dirty } : null
}

function setView(phase: SyncPhase, o: { on: boolean; available: boolean; remote?: string | null; why?: string; stop?: PcSyncView['stop'] }): PcSyncView {
  view = {
    available: o.available,
    on: o.on,
    phase,
    line: phaseLine(phase, { remote: o.remote, why: o.why }),
    build: stamp(),
    ...(o.remote ? { remoteShort: o.remote.slice(0, 8) } : {}),
    checkedAt: Date.now(),
    ...(o.stop ? { stop: o.stop } : {})
  }
  return view
}

function toast(body: string): void {
  if (headless || !Notification.isSupported()) return
  try {
    new Notification({ title: 'Evani.App', body }).show()
  } catch {
    // The chat notice still says it.
  }
}

function notice(text: string, tone: 'info' | 'error'): void {
  const p = ownProject()
  if (!p) return
  try {
    chat.postNotice(p.id, text, tone)
  } catch {
    // Logged below.
  }
}

// One card per distinct stop (the same reason, versions and folder state): no repeats every hour. True: it was posted now.
function cardStop(key: string, text: string): boolean {
  const saved = readSaved()
  if (saved.lastCard === key) return false
  writeSaved({ ...saved, lastCard: key })
  notice(text, 'error')
  toast(text)
  return true
}

const log = (line: string) => appendUpdateLog(`[two-pc sync] ${redactSecrets(line)}`)

async function act(a: SyncAction, f: SyncFacts, manual = false): Promise<PcSyncView> {
  const base = { on: f.config.on, available: true, remote: f.remote }
  const deps: SyncDeps = {
    run: git,
    now: () => new Date(),
    audit,
    isPrivate,
    startUpdate: async () => {
      const p = ownProject()
      autoStarting = true
      try {
        await beginUpdate('now', true, { ...(p ? { projectId: p.id } : {}), starter: 'other-pc' })
      } finally {
        autoStarting = false
      }
    }
  }
  // Following by itself (a fast-forward, or catching up through its own Restart & update): said here and, over
  // Evani.Link, on the other PC ("EXAMPLE-LAPTOP is updating to match this PC").
  const startFollow = async (target: string, merge: boolean, how: string) => {
    setView('following', base)
    const build = await buildNumberOf(git, target).catch(() => null)
    const saved = readSaved()
    writeSaved({ ...saved, lastFollow: { target, at: Date.now() }, auto: { target, at: Date.now(), ...(manual ? { manual: true } : {}), ...(merge ? { merge: true } : {}) } })
    log(`Following the shared copy to ${target.slice(0, 8)}${build ? ` (build ${build})` : ''} from ${f.installed?.slice(0, 8)}: ${how}`)
    notice(followNotice({ other: otherName, build, short: target.slice(0, 8), merge }), 'info')
    toast(FOLLOW_TOAST)
    tellOther({ kind: 'following', commit: target, build })
  }
  let out: ActOutcome
  switch (a.kind) {
    case 'off':
      return setView('off', { ...base, why: a.why })
    case 'unreachable':
      return setView('unreachable', { ...base, why: a.why })
    case 'wait':
      return setView('waiting', base)
    case 'hold':
      // Not now, and no card: it follows by itself once the hold is over (the minute's watch looks again).
      if (view?.phase !== 'held') log(`The other PC is newer (${a.target.slice(0, 8)}); following waits: ${a.hold}`)
      return setView('held', { ...base, why: followHoldWords(a.hold) })
    case 'in-step': {
      // A version that has been followed is done with: a later stop for it is a new story.
      const saved = readSaved()
      // This PC restarted on the version it followed by itself: it says so here, and the other PC hears it's done.
      if (saved.auto && f.remote) {
        const build = await buildNumberOf(git, f.remote).catch(() => null)
        notice(caughtUpNotice({ other: otherName, build, short: f.remote.slice(0, 8) }), 'info')
        tellOther({ kind: 'done', commit: f.remote, build })
      }
      if (saved.lastFollow || saved.lastCard || saved.auto || saved.laterUntil) writeSaved(saved.ranBuild ? { ranBuild: saved.ranBuild } : {})
      return setView('in-step', base)
    }
    case 'stop':
      out = a
      break
    case 'lead':
      setView('leading', base)
      out = await lead(a, f, deps)
      break
    case 'follow': {
      await startFollow(a.target, false, a.pull ? 'fast-forwarding the folder' : 'the folder is on it already')
      try {
        out = await follow(a, f, deps)
      } catch (e) {
        out = { kind: 'stop', reason: 'update-failed', detail: (e as Error).message }
      }
      break
    }
    case 'catch-up': {
      await startFollow(a.target, true, `this PC has ${a.own ? 'work of its own' : 'the app’s own saved files'} too, so its Restart & update puts both together first`)
      try {
        out = await catchUp(a, f, deps)
      } catch (e) {
        out = { kind: 'stop', reason: 'update-failed', detail: (e as Error).message }
      }
      break
    }
  }
  switch (out.kind) {
    case 'pushed': {
      log(`Sent ${out.commit.slice(0, 8)} to the shared copy`)
      notice(`Sent this version (${out.commit.slice(0, 8)}) to your other PC; it updates to it by itself.`, 'info')
      knownRemote = out.commit
      tellOther({ kind: 'sent', commit: out.commit, build: await buildNumberOf(git, out.commit).catch(() => null) })
      return setView('in-step', { ...base, remote: out.commit })
    }
    case 'following':
      log(`Restart & update started for ${out.target.slice(0, 8)}${out.merge ? ' (it brings both PCs’ work together first)' : ''}${out.savePoint ? `; save point ${out.savePoint}` : ''}`)
      return setView('following', { ...base, remote: out.target })
    case 'unreachable':
      return setView('unreachable', { ...base, why: out.why })
    case 'stop': {
      const text = stopText(out.reason, out.detail)
      log(`Stopped: ${out.reason}${out.detail ? ` (${out.detail})` : ''}`)
      const saved = readSaved()
      // A follow under way stopped before its Restart & update began: it is over.
      if (saved.auto) writeSaved({ ...saved, auto: null })
      // Already said in the window and the chat when its Restart & update stopped (autoEnded): no second card.
      const told = !!f.lastFollow?.reported && f.lastFollow.target === f.remote
      if (!told && cardStop(`${out.reason}|${f.installed}|${f.local}|${f.remote}`, text) && (f.installedVsRemote === 'behind' || f.installedVsRemote === 'diverged'))
        // This PC was meant to follow and can't: the other PC hears it, once per distinct stop.
        tellOther({ kind: 'gave-up', commit: f.remote ?? '', why: gaveUpWhy(out.reason) })
      return setView('stopped', { ...base, stop: { reason: out.reason, text } })
    }
  }
}

// One check: read where things stand, decide, act. `manual`: the owner pressed Check now (a version that failed
// once may be tried again, and his own holds don't apply).
export function checkPcSync(o: { manual?: boolean } = {}): Promise<PcSyncView> {
  if (running) return running
  running = (async () => {
    if (!syncAvailableHere()) return setView('off', { on: false, available: false, why: 'Only a copy of Evani.App built from its own folder can follow another PC.' })
    try {
      const hold = o.manual ? undefined : ownerHold()
      const facts = await readFacts(git, { installed: buildInfo()?.commit ?? null, busy: busyNow(), ...(hold ? { hold } : {}), lastFollow: readSaved().lastFollow ?? null })
      knownRemote = facts.remote
      const action = decideSync(facts, o)
      const available = !remoteUrlProblem(facts.config.url)
      if (action.kind === 'off') return setView('off', { on: facts.config.on, available, why: action.why })
      return await act(action, facts, !!o.manual)
    } catch (e) {
      log(`The check stopped: ${(e as Error).message}`)
      return setView('unreachable', { on: true, available: true, why: 'the check stopped' })
    }
  })().finally(() => {
    running = null
  })
  return running
}

export function pcSyncView(): PcSyncView {
  return view ?? { available: syncAvailableHere(), on: false, phase: 'checking', line: phaseLine('checking'), build: stamp() }
}

// The switch in Settings › Updates (the owner's own click). On needs a shared copy whose address is plain GitHub.
export async function setPcSync(on: boolean): Promise<PcSyncView> {
  if (!syncAvailableHere()) return pcSyncView()
  if (on) {
    const c = await readConfig(git)
    if (remoteUrlProblem(c.url)) throw new Error('Evani.App’s folder on this PC has no plain GitHub address to share (see docs/two-pcs.md).')
    await git(['config', CONFIG_ON, 'true'])
  } else await git(['config', CONFIG_ON, 'false'])
  return checkPcSync({ manual: true })
}

// ---- Restart & update ships first (pcSyncCore.ts prepareShip / ship; the owner, 2026-11-15) ----
// pauseControl.ts calls saveToGitHub (below: the "Save to GitHub" pipeline, which brings the other PC's work in with
// prepareShip, then sends and checks) before the new version is built, and shipBuilt once it passed its test start (a
// safety net: the built commit is normally the one just sent); the restart goes only after shipBuilt says 'sent' (or
// 'skip': the sync is off here).

let shipping = false
const setShip = setShipView

// One plain line for "What's in this update" and the building window (null: nothing to say).
export { shipView }
export const shippingNow = (): boolean => shipping

// After a merge: npm run test:quick against the pre-merge head (the type-check, the tests nearest what the merge
// brought in, the smoke set), in its own hidden process. It queues itself with the computer queue like any check.
function mergeChecks(base: string): Promise<{ ok: boolean; why?: string }> {
  const dir = updateSourceDir()
  return new Promise((done) => {
    const child = spawn(process.execPath, [path.join(dir, 'scripts', 'test-quick.mjs'), '--base', base], {
      cwd: dir,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })
    let tail = ''
    const take = (c: Buffer) => (tail = (tail + String(c)).slice(-4000))
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) killTreeSync(child.pid, { timeoutMs: 15_000 })
    }, 30 * 60_000)
    child.on('error', () => {
      clearTimeout(timer)
      done({ ok: false, why: 'the checks couldn’t start' })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      log(`Checks after the merge (test:quick --base ${base.slice(0, 8)}) ended with ${code}`)
      if (code === 0) return done({ ok: true })
      done({ ok: false, why: mergeChecksWhy(code, tail, timedOut) })
    })
  })
}

const shipDeps = (): ShipDeps => ({ run: git, audit, isPrivate, checks: mergeChecks })

// Waits for a version check under way, so the two never act on the folder at once.
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (running) await running.catch(() => null)
  shipping = true
  try {
    return await fn()
  } finally {
    shipping = false
  }
}

function shipStopped(reason: SyncStopReason, detail?: string): void {
  const text = stopText(reason, detail, { held: true })
  log(`Restart & update held: ${reason}${detail ? ` (${detail})` : ''}`)
  setShip({ phase: 'stopped', line: shipLine('stopped', { stop: text }), tone: 'error' })
}

// Once built and test-started: send its commit. 'retry' carries when to try again.
export function shipBuilt(commit: string | null, attempt: number): Promise<ShipOutcome & { retryInMs?: number }> {
  if (!syncAvailableHere()) return Promise.resolve({ kind: 'skip', why: 'not a self-built Evani.App' })
  return exclusive(async () => {
    setShip({ phase: 'sending', line: shipLine('sending'), tone: 'info' })
    const out = await ship(commit, shipDeps()).catch((e): ShipOutcome => ({ kind: 'retry', why: (e as Error).message.slice(0, 120) }))
    switch (out.kind) {
      case 'skip':
        setShip(null)
        return out
      case 'sent':
        log(out.already ? `${out.commit.slice(0, 8)} is already on the shared copy` : `Sent ${out.commit.slice(0, 8)} to the shared copy before the restart`)
        knownRemote = out.commit
        setShip({ phase: 'sent', line: shipLine('sent'), tone: 'info' })
        return out
      case 'retry': {
        const retryInMs = shipRetryDelay(attempt)
        log(`Couldn't send the new version yet (${out.why}); the restart waits and tries again in ${Math.round(retryInMs / 1000)} s`)
        setShip({ phase: 'waiting', line: shipLine('waiting', { why: out.why, retryInMs }), tone: 'wait', retryAt: Date.now() + retryInMs })
        return { ...out, retryInMs }
      }
      case 'rebuild':
        log(`The shared copy moved on while building (${out.why}): building again with it`)
        setShip({ phase: 'merging', line: shipLine('merging'), tone: 'info' })
        return out
      case 'stop':
        shipStopped(out.reason, out.detail)
        autoEnded(out.reason, 'failed')
        return out
    }
  })
}

// The restart was cancelled or went: nothing more to say. (A follow under way that gets here without a Cancel didn't
// build or start: pauseControl.ts has said so in the window and told Evani AI.)
export function clearShip(): void {
  autoEnded('failed', 'failed')
  if (shipView()?.phase !== 'stopped') setShip(null)
  // The step list stays only when it stopped (the window shows which step, and Try again).
  if (pipelineView()?.outcome !== 'failed') setPipelineView(null)
}

// The commit a built version was made from: its own version stamp (rust-shell/scripts/buildStamp.mjs).
function builtCommit(p: PreparedStage): string | null {
  try {
    const stamp = JSON.parse(fs.readFileSync(stageStampFile(p.stage), 'utf8')) as { commit?: unknown }
    return typeof stamp.commit === 'string' ? stamp.commit : null
  } catch {
    return null
  }
}

// ---- "Save to GitHub, then restart & update" (the owner, 2026-11-17; shipPipelineCore.ts) ----
// Restart & update's first step on a PC that sends to GitHub: the one staged pipeline (preflight, commit, push, verify),
// the same routine as `npm run update:ship`; its last stage hands over to the build, test start and restart below. A
// failed stage holds the restart (the window names the step and why; Evani AI is told at high priority); an unanswered
// privacy check is a wait (see REPO-26 (4)). Every run goes to the update log and to
// update/ship-runs.jsonl in the data folder: each stage's result and time, GitHub's answer, the commits sent.

const runsFile = () => path.join(app.getPath('userData'), 'update', 'ship-runs.jsonl')

function logRun(runId: string, r: PipelineResult, startedAt: number): void {
  const tag = `[save to GitHub ${runId}]`
  for (const l of stageLines(r)) log(`${tag} ${l}`)
  if (r.sent.length) log(`${tag} Sent ${r.sent.length} commit${r.sent.length === 1 ? '' : 's'} to the shared copy: ${r.sent.map((c) => c.slice(0, 8)).join(' ')} (head ${r.local?.slice(0, 8)})`)
  if (r.loose.length) log(`${tag} Left out, not saved yet (${r.loose.length}): ${r.loose.slice(0, 40).join(', ')}${r.loose.length > 40 ? ', …' : ''}`)
  if (r.failed) log(`${tag} Stopped at ${r.failed.stage} (${r.failed.code})${r.failed.detail ? `: ${r.failed.detail}` : ''}`)
  if (r.wait) log(`${tag} Waiting ${Math.round(r.wait.ms / 1000)} s: ${r.wait.why}`)
  log(`${tag} Outcome: ${r.outcome} after ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
  const record = JSON.stringify({ runId, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, by: 'Restart & update', ...r })
  void fs.promises
    .mkdir(path.dirname(runsFile()), { recursive: true })
    .then(() => fs.promises.appendFile(runsFile(), `${redactSecrets(record)}\n`))
    .catch(() => {})
}

type PrepareAnswer = { kind: 'go' } | { kind: 'retry'; retryInMs: number; line: string } | { kind: 'stop'; text: string; detail?: string; stage?: string }

export function saveToGitHub(onStep: (line: string) => void, attempt: number): Promise<PrepareAnswer> {
  if (!syncAvailableHere()) {
    setPipelineView(null)
    return Promise.resolve({ kind: 'go' })
  }
  return exclusive(async () => {
    const startedAt = Date.now()
    const runId = new Date(startedAt).toISOString()
    const previous = pipelineView()
    let view: ShipPipelineView = { runId, steps: pendingSteps(), loose: previous?.outcome === 'waiting' ? previous.loose : [], outcome: 'running' }
    let shown = false
    const show = (v: ShipPipelineView, line?: string) => {
      view = v
      if (!shown) return
      setPipelineView(v)
      onStep(line ?? `${v.steps.find((s) => s.state === 'running')?.label ?? STAGE_LABELS.restart}…`)
    }
    const d = shipDeps()
    log(`[save to GitHub ${runId}] Started${attempt ? ` (try ${attempt + 1})` : ''}`)
    const r = await runShipPipeline({
      run: git,
      audit,
      privacy,
      checks: async (base) => {
        onStep('Checking that both PCs’ changes work together…')
        return d.checks(base)
      },
      exists: existsIn(updateSourceDir()),
      attempt,
      // The build, test start and restart come next (pauseControl.ts): the restart step stays "running" until it closes.
      handover: async ({ sent }) => ({ status: 'done', reason: sent ? 'handed to Restart & update now that GitHub has it' : 'handed to Restart & update' }),
      onStep: (stage, state, line) => {
        // Off ("No GitHub"): no step list at all, and today's Restart & update.
        if (stage === 'preflight' && state === 'skipped') return
        shown = true
        const steps = view.steps.map((s) => (s.stage === stage ? { ...s, state: stage === 'restart' && state === 'done' ? ('running' as const) : state, ...(line ? { line } : {}) } : s))
        show({ ...view, steps })
      },
      onLoose: (names) => show({ ...view, loose: names })
    }).catch(
      (e): PipelineResult => ({ ok: false, outcome: 'failed', stages: [], local: null, remote: null, sent: [], loose: [], failed: { stage: 'preflight', code: 'error', reason: (e as Error).message.slice(0, 160) } })
    )
    logRun(runId, r, startedAt)
    switch (r.outcome) {
      case 'off':
        setPipelineView(null)
        return { kind: 'go' }
      case 'sent':
      case 'nothing-to-send':
        if (r.local) knownRemote = r.local
        // On GitHub now: the other PC hears it over Evani.Link at once (else its minute's check finds it).
        if (r.outcome === 'sent' && r.local) tellOther({ kind: 'sent', commit: r.local, build: await buildNumberOf(git, r.local).catch(() => null) })
        show({ ...view, outcome: r.outcome === 'sent' ? 'ready' : 'nothing-to-send' }, 'Building and test-starting the new version…')
        return { kind: 'go' }
      case 'waiting': {
        const ms = r.wait?.ms ?? 60_000
        const line = waitLine(r.wait?.why ?? 'GitHub didn’t answer', Date.now() + ms)
        show({ ...view, outcome: 'waiting', waitUntil: Date.now() + ms }, line)
        return { kind: 'retry', retryInMs: ms, line }
      }
      case 'failed': {
        const f = r.failed ?? { stage: 'preflight' as const, code: 'error' as const, reason: 'Something went wrong.' }
        const steps = view.steps.map((s) => (s.stage === f.stage ? { ...s, state: 'failed' as const, line: f.reason } : s))
        setPipelineView({ ...view, steps, outcome: 'failed', failed: { stage: f.stage, label: STAGE_LABELS[f.stage], reason: f.reason } })
        // A follow by itself that couldn't put both PCs' work together (a clash, failing checks): it gives up plainly here
        // (the window and the chat say it, Evani AI is asked to merge by hand) and the other PC is told.
        autoEnded(f.code, f.code === 'merge-conflict' ? 'clash' : f.code === 'merge-checks' ? 'checks' : 'failed')
        return { kind: 'stop', text: failedLine(f.stage, f.reason), detail: `${f.code}${f.detail ? `: ${f.detail}` : ''}`, stage: f.stage }
      }
    }
  })
}

// Does Restart & update save to GitHub first on this PC? (The window's and the phone's words; read only.)
export async function shipFirstNow(): Promise<boolean> {
  if (!syncAvailableHere()) return false
  const c = await readConfig(git)
  return c.on && remoteUrlProblem(c.url) !== 'not-github'
}

// Before the click: does this PC send to GitHub first, and which loose changes would be left out? (Read only.)
export async function shipPlan(): Promise<ShipPlan> {
  try {
    const shipFirst = await shipFirstNow()
    return { shipFirst, loose: shipFirst ? await looseChanges(git) : [] }
  } catch {
    return { shipFirst: false, loose: [] }
  }
}

// Restart & update asks these (pauseControl.ts): only in a self-built Evani.App with the sync switched on do they do
// anything; otherwise 'go' and 'sent' straight away, and Restart & update goes as before.
setShipHooks({
  prepare: (onStep, attempt) => saveToGitHub(onStep, attempt),
  ship: async (p, attempt) => {
    // A follow this PC started by itself is built and test-started: its restart waits while the owner streams live or
    // is using this PC (it looks again each minute; Cancel stops it, and counts as his Later).
    const hold = syncAvailableHere() ? restartHoldNow() : undefined
    if (hold) {
      const line = restartHoldLine(hold)
      if (shipView()?.line !== line) log(`Built and ready to match the other PC; the restart waits (${hold})`)
      setShip({ phase: 'waiting', line, tone: 'wait', retryAt: Date.now() + RESTART_HOLD_RETRY_MS })
      return { kind: 'retry', retryInMs: RESTART_HOLD_RETRY_MS, line }
    }
    const r = await shipBuilt(builtCommit(p), attempt)
    switch (r.kind) {
      case 'skip':
      case 'sent':
        return { kind: 'sent' }
      case 'rebuild':
        return { kind: 'rebuild' }
      case 'retry':
        return { kind: 'retry', retryInMs: r.retryInMs ?? 60_000, line: shipLine('waiting', { why: r.why, retryInMs: r.retryInMs }) }
      case 'stop':
        return { kind: 'stop', text: stopText(r.reason, r.detail, { held: true }), detail: r.detail }
    }
  },
  clear: clearShip
})

// The light watch: has the shared copy's head moved since the last fetch? Then check properly now.
async function watch(): Promise<void> {
  if (running || shipping || !syncAvailableHere()) return
  // Following waited for the owner (Later, a live stream, a restart question) or for an update to finish: once that is
  // over, it follows now rather than at the hourly check.
  if ((view?.phase === 'held' && !ownerHold()) || (view?.phase === 'waiting' && !busyNow())) {
    log('What the follow waited for is over: checking now')
    await checkPcSync()
    return
  }
  const c = await readConfig(git).catch(() => null)
  if (!c?.on || remoteUrlProblem(c.url)) return
  const head = await remoteHeadNow(git, c.remote, c.branch)
  if (!head) return
  const tracked = knownRemote ?? (await resolve(git, `refs/remotes/${c.remote}/${c.branch}`))
  if (head !== tracked) {
    log(`The shared copy moved to ${head.slice(0, 8)}: checking now`)
    await checkPcSync()
  }
}

let started = false
export function startPcSync(): void {
  if (started || !syncAvailableHere()) return
  started = true
  whenHealthy(() => {
    setTimeout(() => void checkPcSync().catch(() => {}), 20_000).unref()
    setInterval(() => void checkPcSync().catch(() => {}), HOUR_MS).unref()
    setInterval(() => void watch().catch(() => {}), WATCH_MS).unref()
  })
}
