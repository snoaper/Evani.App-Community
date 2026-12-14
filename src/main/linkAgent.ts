// Evani.Link built into Evani.App, wired in (the logic is in linkAgentCore.ts; docs/evani-link-built-in.md).
//
//   - What this Evani.App carries: <install>/resources/bin/evani-link-agent.exe, evani-link.exe,
//     evani-link-firewall.exe, evani-link-camera-setup.exe and evani-link.json (package.mjs step 3b, rust-shell/scripts/linkBuild.mjs);
//     on a Mac, Evani.App.app/Contents/Resources/bin/evani-link-agent, evani-link and evani-link.json for that kind of
//     Mac (scripts/release-build.mjs step 1c, built and signed on Codemagic).
//   - Ours runs from a copy in <data>/evani-link/bin (a fixed path: an update never meets it in use, and the
//     firewall rule for it lasts), started detached, so it keeps running through Restart & update. On a Mac the copy
//     is checked before every start (its real checksum and its Developer ID signature: macStartProblem).
//   - Settings › Evani Plus › Evani.Link and screen share: the state in plain words, the on/off switch (off also gives the copy installed by
//     hand its start at sign-in back, while it is still installed: handBackPlan) and the firewall button (Windows
//     asks for the administrator's Yes; also when the only rule is the uninstalled hand-installed copy's).
//   - A test copy (headless), the side-by-side Beta and a dev run never start or take over anything, unless a
//     test names its own settings folder (EVANI_LINK_CONFIG_DIR) and asks for it (EVANI_LINK_AGENT_TEST=1); a
//     take-over is only ever done by the real installed Evani.App.

import { app, BrowserWindow, desktopCapturer, shell, systemPreferences } from 'electron'
import { execFile, execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createViewLookup } from './lookupCacheCore'
import { createDeviceStore, readThisDevice, rememberPeers, withDevices, type DeviceStore } from './linkDeviceCore'
import { linkSpeedFor, onLinkSpeed } from './liveLink'
import { deviceOs, linkSpeedWords, type LinkDeviceForm, type LinkDeviceOs } from '../shared/linkDevice'
import { LinkAgentSupervisor, beatIsFresh, linkProgramEnv, heartbeatFile, parseBundle, parseHeartbeat, parseNetworkCheck, sameProgram, trayBeside, type LinkBundle } from './linkAgentCore'
import { decideLinkSwitch, linkSetUp, switchRecord } from './linkSwitchCore'
import { linkConfigDir, makeLinkApi, readLinkEndpoint } from './liveLinkCore'
import { linkMacVerifyArgs, macProgramProblem, TEAM_ID, teamOf, type MacTrustDeps } from './linkMacTrustCore'
import { isSideBySide } from './sideBySide'
import { handBackPlan, isMacPermissionKey, linkPlatformBlock, linkPrograms, MAC_PERMISSION_PANES, startupProgram, type BuiltInLinkView, type MacPermissionState } from '../shared/linkAgent'
import type { PeerHealthFacts } from '../shared/pcHealth'
import { CAMERA_SETUP_DONE, CAMERA_SETUP_REFUSED } from '../shared/linkPeripherals'
import { linkViewClose, linkViewFollow, linkViewNotice } from './linkView'
import { createPipeHelper, makeCheckedClient, parseSharingWas, sharingBack, sharingOffKept, type SharingBackResult, type SharingWas } from '../../scripts/linkPipe.mjs'

// The programs per system (shared/linkAgent.ts linkPrograms): a Mac has no firewall helper or camera setup.
const PROGRAM_NAMES = linkPrograms(process.platform)
const AGENT = PROGRAM_NAMES.agent
const CLI = PROGRAM_NAMES.cli
const FIREWALL = PROGRAM_NAMES.firewall
const CAMERA_SETUP = PROGRAM_NAMES.cameraSetup // Evani.Link 0.6.4: the virtual camera's one-time setup (Windows)
const PROGRAMS = PROGRAM_NAMES.all
const NOTE = 'evani-link.json'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'
const RUN_VALUE = 'Evani.Link' // Evani.Link's own start-up entry (its installer's RUN_VALUE)
// Windows' own "disabled" mark for a start-up entry (as Task Manager's Disable writes it).
const DISABLED = '030000000000000000000000'

let sup: LinkAgentSupervisor | null = null
let log: (line: string) => void = () => {}
let leftRunning = false

const dataDir = (): string => path.join(app.getPath('userData'), 'evani-link')
const binDir = (): string => path.join(dataDir(), 'bin')
// The installed Evani.App: the Rust shell on Windows; on a Mac the packaged Electron app (its Contents/Resources).
const installedApp = (): boolean => process.env.EVANI_SHELL === '1' || (process.platform === 'darwin' && app.isPackaged)
const bundledDir = (): string | null => (process.env.EVANI_LINK_BUNDLE_DIR ? process.env.EVANI_LINK_BUNDLE_DIR : installedApp() && process.resourcesPath ? path.join(process.resourcesPath, 'bin') : null)

function testRun(headless: boolean): boolean {
  return headless && !!process.env.EVANI_LINK_CONFIG_DIR && process.env.EVANI_LINK_AGENT_TEST === '1'
}

// Why it can't run in this copy of Evani.App ('' when it can).
function unsupported(headless: boolean): string {
  const platform = linkPlatformBlock(process.platform)
  if (platform) return platform
  if (testRun(headless)) return ''
  if (headless) return 'A test copy of Evani.App never starts Evani.Link.'
  if (isSideBySide()) return 'The side-by-side copy of Evani.App leaves Evani.Link to the main one.'
  if (!installedApp()) return 'Only the installed Evani.App runs Evani.Link.'
  return ''
}

const readText = async (f: string): Promise<string | null> => {
  try {
    return await fs.promises.readFile(f, 'utf8')
  } catch {
    return null
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function run(file: string, args: string[], timeout = 20_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, encoding: 'utf8', env: agentEnv() }, (err, stdout, stderr) => {
      resolve({ code: err ? Number((err as NodeJS.ErrnoException & { code?: unknown }).code) || 1 : 0, out: `${stdout ?? ''}${stderr ?? ''}` })
    })
  })
}

async function sha256(file: string): Promise<string> {
  const h = crypto.createHash('sha256')
  await new Promise<void>((resolve, reject) => fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve()).on('error', reject))
  return h.digest('hex')
}

async function bundle(): Promise<(LinkBundle & { sha256: Record<string, string> }) | null> {
  const dir = bundledDir()
  if (!dir) return null
  const text = await readText(path.join(dir, NOTE))
  const b = parseBundle(text)
  if (!b) return null
  let sums: Record<string, string> = {}
  try {
    sums = JSON.parse(text ?? '{}').sha256 ?? {}
  } catch {}
  if (b.built && !PROGRAMS.every((n) => fs.existsSync(path.join(dir, n)))) return { ...b, built: false, reason: 'Its programs are missing from this Evani.App’s folder.', sha256: {} }
  return { ...b, sha256: sums }
}

// The copy in <data>/evani-link/bin is the carried one (its record names the same checksums).
async function copyIsCurrent(): Promise<boolean> {
  const b = await bundle()
  if (!b?.built) return true
  const rec = await readText(path.join(binDir(), 'installed.json'))
  try {
    const sums = JSON.parse(rec ?? '').sha256 ?? {}
    return PROGRAMS.every((n) => sums[n] && sums[n] === b.sha256[n] && fs.existsSync(path.join(binDir(), n)))
  } catch {
    return false
  }
}

async function install(): Promise<void> {
  const src = bundledDir()
  const b = await bundle()
  if (!src || !b?.built) throw new Error('this Evani.App carries no Evani.Link')
  await fs.promises.mkdir(binDir(), { recursive: true })
  const sums: Record<string, string> = {}
  for (const n of PROGRAMS) {
    const to = path.join(binDir(), n)
    const tmp = `${to}.${process.pid}.tmp`
    await fs.promises.copyFile(path.join(src, n), tmp)
    await fs.promises.rename(tmp, to)
    // A Mac: the programs must stay runnable (the copy keeps the mode, this makes sure).
    if (process.platform !== 'win32') await fs.promises.chmod(to, 0o755)
    sums[n] = await sha256(to)
    if (b.sha256[n] && sums[n] !== b.sha256[n]) throw new Error(`the copy of ${n} doesn’t match the one Evani.App carries`)
  }
  await fs.promises.writeFile(path.join(binDir(), 'installed.json'), JSON.stringify({ version: b.version, commit: b.commit, sha256: sums, at: new Date().toISOString() }, null, 2))
  log(`[evani-link] Evani.Link ${b.version} put in place in ${binDir()}`)
}

// ---- A Mac: the copy is checked before every start (linkMacTrustCore.ts; security review S4) ----
//
// A program Evani.App starts inherits its Screen Recording and Accessibility permissions, and the copy sits in a folder
// this user can write to: before each start its real checksum must be the one the signed app bundle carries, and its
// signature must meet the Developer ID requirement of Evani.App's own team. A changed copy is put back from the bundle
// once and checked again; any failure means it isn't started. installed.json only says which version was put in place.
const CODESIGN = '/usr/bin/codesign'
let macTeamRead: Promise<string> | null = null
let macTeamNow = ''
// The team id of the running Evani.App (its bundle: Contents/Resources/..), read once.
function macTeam(): Promise<string> {
  if (!macTeamRead) {
    const appBundle = path.resolve(process.resourcesPath, '..', '..')
    macTeamRead = new Promise<string>((resolve) => {
      execFile(CODESIGN, ['-dv', '--verbose=2', appBundle], { timeout: 20_000, encoding: 'utf8', windowsHide: true, env: agentEnv() }, (_err, stdout, stderr) => resolve(teamOf(`${stdout ?? ''}\n${stderr ?? ''}`)))
    }).then((t) => {
      macTeamNow = t
      if (!t) macTeamRead = null // asked again next time (nothing is started meanwhile)
      return t
    })
  }
  return macTeamRead
}
const macTrustDeps: MacTrustDeps = {
  sha256,
  codesign: (args) => new Promise((resolve) => execFile(CODESIGN, args, { timeout: 20_000, encoding: 'utf8', windowsHide: true, env: agentEnv() }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: `${stdout ?? ''}${stderr ?? ''}` })))
}
let macSums: Record<string, string> = {} // the bundle's checksums, as last read (for the check at Quit)

async function macCheckOnce(name: string): Promise<string> {
  const b = await bundle()
  macSums = b?.sha256 ?? {}
  return macProgramProblem(path.join(binDir(), name), { name, expectedSha: b?.sha256?.[name], team: await macTeam() }, macTrustDeps)
}

// '' when the program may be started (not a Mac: always ''); otherwise why not.
// repair: a changed copy may be put back first (only while ours isn't running: not when stopping it).
async function macStartProblem(name: string, repair = true): Promise<string> {
  if (process.platform !== 'darwin') return ''
  let why = await macCheckOnce(name)
  if (repair && /was changed after it was put in place|can’t be read/.test(why)) {
    log(`[evani-link] ${why}: putting the carried copy back`)
    try {
      await install()
      why = await macCheckOnce(name)
    } catch (e) {
      why = `${why}; putting it back failed (${(e as Error).message})`
    }
  }
  if (why) log(`[evani-link] not started: ${why}`)
  return why
}

// The same check at Quit, which can't wait: with the checksums and team id already read (none read: not started).
function macStartProblemNow(name: string): string {
  if (process.platform !== 'darwin') return ''
  const file = path.join(binDir(), name)
  let sum = ''
  try {
    sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return `${name} can’t be read`
  }
  if (!macSums[name] || sum !== macSums[name]) return `${name} isn’t the copy this Evani.App carries`
  if (!TEAM_ID.test(macTeamNow)) return 'the signature can’t be checked'
  try {
    execFileSync(CODESIGN, linkMacVerifyArgs(macTeamNow, file), { timeout: 5_000, stdio: 'ignore', windowsHide: true, env: agentEnv() })
    return ''
  } catch {
    return `${name} isn’t signed by Evani.App’s own Developer ID`
  }
}

// The folder argument only for a test's own folder; the real agent uses Evani.Link's default (the same folder the
// copy installed by hand uses).
const folderArgs = (): string[] => (process.env.EVANI_LINK_CONFIG_DIR ? ['--config-dir', process.env.EVANI_LINK_CONFIG_DIR] : [])

// No Evani.Link test setting ever reaches a Link program started from here (linkProgramEnv; security review S6).
const agentEnv = (): NodeJS.ProcessEnv => linkProgramEnv(process.env)

async function startAgent(): Promise<number> {
  const why = await macStartProblem(AGENT)
  if (why) throw new Error(why)
  return new Promise((resolve, reject) => {
    // Outside Evani.App's job (the Rust shell's bridge hands a detached start to the shell: CREATE_BREAKAWAY_FROM_JOB),
    // so it keeps running while Evani.App restarts.
    const child = spawn(path.join(binDir(), AGENT), folderArgs(), { detached: true, stdio: 'ignore', windowsHide: true, cwd: binDir(), env: agentEnv() })
    child.once('spawn', () => {
      child.unref()
      resolve(child.pid ?? 0)
    })
    child.once('error', reject)
  })
}

// Asks the agent to stop: its local API first (Goodbye to the other PC), else its stop signal through the CLI.
async function stopRequest(pid: number): Promise<void> {
  const ep = readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
  if (ep && (!ep.pid || ep.pid === pid)) {
    try {
      await makeLinkApi(ep, 5000).post('/v1/quit')
      return
    } catch {}
  }
  const cli = path.join(binDir(), CLI)
  if (!fs.existsSync(cli)) return
  if (await macStartProblem(CLI, false)) {
    // A Mac whose command line failed its check: ours is stopped by its own process id instead.
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
    return
  }
  await run(cli, [...folderArgs(), 'agent', 'stop'], 20_000)
}

// Switching it off: the shared mouse and keyboard off through ours (the agent with this pid) before it stops, so no
// other PC keeps control of this one and the settings the hand-installed copy shares keep them off. Over the checked
// pipe (scripts/linkPipe.mjs): the server must be this pid (the supervisor knows it as ours by its heartbeat's
// program), evani-link-agent.exe, run by this user, on the same connection the token goes on.
const pipes = createPipeHelper({ idleMs: 10_000 })
async function inputOff(pid: number): Promise<{ ok: boolean; was: SharingWas | null }> {
  const ep = readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
  if (!ep || ep.pid !== pid) return { ok: false, was: null }
  return sharingOffKept(makeCheckedClient({ address: ep.address, token: ep.token, pid }, pipes, AGENT))
}

// Switched on again by the owner's click: what was shared before it went off, back through ours (this pid only, the
// same checked pipe).
async function inputBack(pid: number, was: SharingWas, o: { mine: Set<string>; check(): Promise<boolean> }): Promise<SharingBackResult> {
  const ep = readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
  if (!ep || ep.pid !== pid) return 'retry'
  return sharingBack(makeCheckedClient({ address: ep.address, token: ep.token, pid }, pipes, AGENT), was, o)
}

// The note of what was shared, between the switch going off and on: one small file in Evani.App's own data folder,
// written whole (a temp file, then renamed). Removed: if it can't be deleted, it is written over with a record that is
// no note ({}), so nothing is ever acted on from it.
const sharingNoteFile = (): string => path.join(dataDir(), 'sharing-before-off.json')
const sharingNote = {
  read: async (): Promise<SharingWas | null> => parseSharingWas(await readText(sharingNoteFile())),
  write: async (was: SharingWas | null): Promise<void> => {
    const file = sharingNoteFile()
    if (!was) {
      try {
        return await fs.promises.rm(file, { force: true })
      } catch (e) {
        await fs.promises.writeFile(file, '{}')
        log(`[evani-link] the note of what was shared couldn't be deleted (${(e as Error).message}); it was emptied instead`)
        return
      }
    }
    await fs.promises.mkdir(dataDir(), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await fs.promises.writeFile(tmp, JSON.stringify(was, null, 2))
    await fs.promises.rename(tmp, file)
  }
}

// The gate a put-back waits for (linkPair.ts sets it: no pairing under way, "Same network only" settled). Not set yet:
// closed.
let restoreGate: (() => Promise<{ ok: boolean; why?: string }>) | null = null
export function setLinkRestoreGate(fn: () => Promise<{ ok: boolean; why?: string }>): void {
  restoreGate = fn
}
// A put-back is under way: no pairing starts meanwhile (linkPair.ts setupBusy).
export function linkSharingRestoring(): boolean {
  return sup?.restoringNow() === true
}
// A PC unlinked on the setup card leaves the note of what was shared (linkSetupCore.ts unlink).
export function linkSharingForget(id: string): Promise<void> {
  return sup ? sup.forgetPeer(id) : Promise.resolve()
}

// The agent's last error line, from its newest log file (its own words).
async function lastError(): Promise<string> {
  const dir = path.join(linkConfigDir(), 'logs')
  try {
    const names = (await fs.promises.readdir(dir)).filter((n) => /\.log$/i.test(n))
    let newest = ''
    let at = 0
    for (const n of names) {
      const s = await fs.promises.stat(path.join(dir, n))
      if (s.mtimeMs > at) {
        at = s.mtimeMs
        newest = n
      }
    }
    if (!newest) return ''
    const fh = await fs.promises.open(path.join(dir, newest), 'r')
    try {
      const size = (await fh.stat()).size
      const len = Math.min(size, 64 * 1024)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, size - len)
      const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => /\bERROR\b/.test(l))
      return (lines.pop() ?? '').replace(/^.*?\bERROR\b[\]:\s]*/, '').slice(0, 300)
    } finally {
      await fh.close()
    }
  } catch {
    return ''
  }
}

// ---- The copy installed by hand: its start at sign-in ----

const recordFile = (): string => path.join(dataDir(), 'took-over.json')

async function regQuery(key: string, value: string): Promise<{ type: string; data: string } | null> {
  const r = await run('reg', ['query', key, '/v', value])
  if (r.code !== 0) return null
  const m = new RegExp(`^\\s*${value.replace('.', '\\.')}\\s+(REG_\\w+)\\s+(.*)$`, 'mi').exec(r.out)
  return m ? { type: m[1], data: m[2].trim() } : null
}

async function disableAutostart(otherExe: string): Promise<string | null> {
  const runValue = await regQuery(RUN_KEY, RUN_VALUE)
  if (!runValue) return null
  // Only the hand-installed Evani.Link's own entry (it starts the agent that holds the folder now).
  if (!runValue.data.toLowerCase().includes(path.basename(otherExe).toLowerCase())) return null
  const before = await regQuery(APPROVED_KEY, RUN_VALUE)
  if (before?.data.toUpperCase().startsWith('03')) return runValue.data // already off
  await fs.promises.mkdir(dataDir(), { recursive: true })
  await fs.promises.writeFile(recordFile(), JSON.stringify({ at: new Date().toISOString(), run: runValue.data, approvedBefore: before?.data ?? null }, null, 2))
  const r = await run('reg', ['add', APPROVED_KEY, '/v', RUN_VALUE, '/t', 'REG_BINARY', '/d', DISABLED, '/f'])
  if (r.code !== 0) throw new Error(r.out.trim() || 'reg add failed')
  log(`[evani-link] the Evani.Link installed by hand no longer starts at sign-in (Windows' own switch; Settings › Evani Plus › Evani.Link and screen share gives it back)`)
  return runValue.data
}

// Gives the copy installed by hand its start at sign-in back (the owner switched the built-in one off), only while
// it is still installed (handBackPlan): uninstalled, nothing is switched back on. Returns the program to start, or null.
async function restoreAutostart(): Promise<string | null> {
  const text = await readText(recordFile())
  if (!text) return null
  let rec: { run?: string; approvedBefore?: string | null } | null = null
  try {
    rec = JSON.parse(text)
  } catch {}
  const runNow = (await regQuery(RUN_KEY, RUN_VALUE))?.data ?? null
  const plan = handBackPlan(rec, runNow, (f) => fs.existsSync(f))
  if (plan.approved === 'restore' && rec?.approvedBefore) await run('reg', ['add', APPROVED_KEY, '/v', RUN_VALUE, '/t', 'REG_BINARY', '/d', rec.approvedBefore, '/f'])
  else if (plan.approved === 'delete') await run('reg', ['delete', APPROVED_KEY, '/v', RUN_VALUE, '/f'])
  await fs.promises.rm(recordFile(), { force: true })
  log(plan.start ? '[evani-link] the Evani.Link installed by hand starts at sign-in again' : '[evani-link] the Evani.Link installed by hand is no longer installed: nothing to give its start at sign-in back to')
  return plan.start
}

// The Evani.Link installed by hand: its fixed install folder (its installer's InstallDir), or the program the
// take-over found running.
const HAND_AGENT = (): string => path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'Programs', 'Evani.Link', AGENT)
// Display only. The actual take-over and restore checks still inspect current state.
const handCopyMissing = createViewLookup({
  max: 4, freshMs: () => 15_000,
  async find(from) {
    for (const file of new Set([HAND_AGENT(), from])) {
      if (!file) continue
      try { await fs.promises.access(file); return false }
      catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
    }
    return true
  }
}, tell)

function handCopyGone(v: BuiltInLinkView): boolean {
  const from = v.tookOver ? startupProgram(v.tookOver.from) : null
  return handCopyMissing(from ?? '') ?? false
}

// The take-over closes the hand-installed copy's tray program too (it would start its agent again): the processes
// whose program is exactly the tray beside that agent (trayBeside), each ended by its process id. Never by name alone
// (the name only narrows Windows' list), never ours.
async function closeTray(otherExe: string): Promise<number> {
  const tray = trayBeside(otherExe, path.join(binDir(), AGENT))
  if (!tray || !fs.existsSync(tray)) return 0
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  const ps = `Get-CimInstance Win32_Process -Filter "Name='evani-link-tray.exe'" | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq ${q(tray)}) } | ForEach-Object { $_.ProcessId }`
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 20_000)
  const pids = r.code === 0 ? r.out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid) : []
  let n = 0
  for (const pid of pids) {
    try {
      process.kill(pid)
      n++
    } catch {}
  }
  return n
}

// ---- The owner's switch ----

const switchFile = (): string => path.join(dataDir(), 'settings.json')
// Set up on this PC (linkSwitchCore.ts linkSetUp): read in enabledNow() with the start-up decision, then kept as the
// owner's switch changes. The sidebar's quick switch shows only when it is true (shared/linkAgent.ts quickSwitchShown).
let setUpNow = false
// Off by default for a new user; on wherever the built-in one already ran or took over (linkSwitchCore.ts). Small
// files only, read once at start-up.
function enabledNow(): boolean {
  const read = (f: string): string | null => {
    try {
      return fs.readFileSync(f, 'utf8')
    } catch {
      return null
    }
  }
  const hb = parseHeartbeat(read(heartbeatFile(linkConfigDir())))
  const oursRunning = !!hb && beatIsFresh(hb, Date.now()) && alive(hb.pid) && sameProgram(hb.exe, path.join(binDir(), AGENT))
  const d = decideLinkSwitch({ settings: read(switchFile()), tookOver: fs.existsSync(recordFile()), installed: fs.existsSync(path.join(binDir(), 'installed.json')), oursRunning })
  if (d.write) {
    try {
      fs.mkdirSync(dataDir(), { recursive: true })
      fs.writeFileSync(switchFile(), JSON.stringify(d.write, null, 2))
    } catch {}
    log(d.enabled ? `[evani-link] on: kept on from before (${d.why})` : '[evani-link] off until it is switched on in Settings › Evani Plus › Evani.Link and screen share (a new set-up)')
  }
  setUpNow = linkSetUp(d.write ? JSON.stringify(d.write) : read(switchFile()))
  return d.enabled
}


// ---- Wiring ----

// Evani.Link's full-screen view and notices (linkView.ts) follow our agent only while it is switched on and runs: a
// copy installed by hand has its own tray for them.
// Told once each time Evani.App's own agent is running and answering (a new run, or a new version): linkPair.ts sets
// "Same network only" once on the first agent with link_scope, whether or not the card is open (security review S3).
let runningListener: (() => void) | null = null
let runningSeen = ''
export function onLinkAgentRunning(cb: () => void): void {
  runningListener = cb
  runningSeen = ''
}

function followView(): void {
  const v = sup?.view()
  const key = v && v.enabled && v.run === 'running' && !v.unanswered ? `${v.runningVersion}|${v.restarts}` : ''
  if (key !== runningSeen) {
    runningSeen = key
    if (key && runningListener) {
      try {
        runningListener()
      } catch {}
    }
  }
  linkViewFollow(!!v && v.enabled && v.run === 'running', {
    log: (l) => log(l),
    changed: () => tell(),
    // a hotkey that couldn't open a PC is said in plain words: linked now, or another Evani.Link version (noticeToast)
    facts: (name) => {
      const p = sup?.view().peers.find((x) => x.name === name)
      return p ? { linked: p.linked === true, mismatch: p.mismatch === true } : null
    }
  })
}

function tell(): void {
  if (!sup) return
  const v = view()
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('linkAgent:changed', v)
}

// ---- The sidebar status box's device icons, and the link's speed (linkDeviceCore.ts, shared/linkDevice.ts) ----

// The owner's icon pick per PC and what Evani.Link last reported about each linked PC: one small file in Evani.App's
// own data folder, read once, written in order whenever a pick or a report changes.
const devicesFile = (): string => path.join(dataDir(), 'devices.json')
let deviceStore: DeviceStore | null = null
let deviceSaves: Promise<void> = Promise.resolve()
function devices(): DeviceStore {
  if (deviceStore) return deviceStore
  deviceStore = createDeviceStore({
    read: () => {
      try {
        return fs.readFileSync(devicesFile(), 'utf8')
      } catch {
        return null
      }
    },
    write: (text) => {
      deviceSaves = deviceSaves
        .then(() => fs.promises.mkdir(dataDir(), { recursive: true }))
        .then(() => fs.promises.writeFile(devicesFile(), text))
        .catch((e) => log(`[evani-link] the device icons couldn't be saved: ${(e as Error).message}`))
    }
  })
  return deviceStore
}

// What kind of computer this PC is: asked once, hidden, a moment after it is first needed (the box shows only once
// Evani.Link is set up). Until then, and when it can't be read, the box guesses from this PC's name.
let thisRead: { os: LinkDeviceOs; form: LinkDeviceForm } = { os: deviceOs(process.platform), form: 'unknown' }
let thisAsked = false
function readThisPcOnce(): void {
  if (thisAsked || !sup || !setUpNow) return
  thisAsked = true
  void readThisDevice(process.platform, (file, args) => run(file, args, 20_000)).then((r) => {
    thisRead = r
    tell()
  })
}

// The pill's words for every linked PC now: the window is told only when they change (Evani.Link's summary comes once
// a second while a screen is watched; the rounded words change far less often).
let speedShown = ''
function speedChanged(): void {
  if (!sup) return
  const sig = sup
    .view()
    .peers.map((p) => {
      const w = p.linked && p.id ? linkSpeedWords(linkSpeedFor(p.id)) : null
      return w ? `${w.speed}|${w.response}` : ''
    })
    .join(';')
  if (sig === speedShown) return
  speedShown = sig
  tell()
}

// A Mac: what macOS says about Evani.App's Screen Recording and Accessibility permissions (read only; the agent Evani.App
// starts works under them). Null elsewhere.
function macPermissions(): MacPermissionState | null {
  if (process.platform !== 'darwin') return null
  let screen = 'unknown'
  let accessibility: boolean | null = null
  try {
    screen = systemPreferences.getMediaAccessStatus('screen')
  } catch {}
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false)
  } catch {}
  return { screen, accessibility }
}

// The other PCs' health (shared/pcHealth.ts), from project sync's hellos (projectSync.ts sets it): put on each peer
// by its Evani.Link device id. projectSync.ts tells the window again after each hello with a health note.
let peerHealthSource: (() => Record<string, PeerHealthFacts>) | null = null
export function setPeerHealthSource(fn: () => Record<string, PeerHealthFacts>): void {
  peerHealthSource = fn
}
export function refreshLinkAgentView(): void {
  tell()
}
function withHealth(v: BuiltInLinkView): BuiltInLinkView {
  let all: Record<string, PeerHealthFacts> = {}
  try {
    all = peerHealthSource?.() ?? {}
  } catch {}
  if (!Object.keys(all).length) return v
  return { ...v, peers: v.peers.map((p) => (p.id && all[p.id] ? { ...p, health: all[p.id] } : p)) }
}

let reasonUnsupported = ''
export function view(): BuiltInLinkView {
  if (!sup) return { run: 'unsupported', version: '', runningVersion: '', reason: reasonUnsupported, device: '', peers: [], firewall: null, tookOver: null, handCopyGone: false, restarts: 0, enabled: true }
  const v = sup.view()
  const notice = linkViewNotice()
  const mac = macPermissions()
  return withHealth(withDevices({ ...v, handCopyGone: handCopyGone(v), setUp: setUpNow, ...(notice ? { inputNotice: notice } : {}), ...(mac ? { mac } : {}) }, { store: devices(), thisRead, thisName: os.hostname(), speed: linkSpeedFor }))
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerLinkAgentHandlers(handle: Handle): void {
  handle('linkAgent:view', () => view())
  handle('linkAgent:setEnabled', async (on: unknown) => {
    if (!sup) return view()
    await fs.promises.mkdir(dataDir(), { recursive: true })
    const rec = switchRecord(await readText(switchFile()), !!on)
    await fs.promises.writeFile(switchFile(), JSON.stringify(rec, null, 2))
    setUpNow = rec.setUp
    readThisPcOnce()
    await sup.setEnabled(!!on)
    if (!on) {
      // Off: the copy installed by hand gets its start at sign-in back, and starts now (as at sign-in), with the shared
      // mouse and keyboard off (ours switched them off in the settings both use, before it stopped). If that couldn't be
      // done it isn't started now: it would come up still sharing (the card says so: SHARING_OFF_FAILED).
      const exe = await restoreAutostart()
      if (exe && fs.existsSync(exe) && sup.view().sharingOff !== 'failed') spawn(exe, ['--autostart'], { detached: true, stdio: 'ignore', windowsHide: true, env: agentEnv() }).unref()
    }
    tell()
    return view()
  })
  // The sidebar status box: the owner's icon pick for one PC (its Evani.Link device id, or this PC), kept for that PC
  // only; 'auto' forgets it, so detection shows again. Changes nothing about the link itself.
  handle('linkAgent:setDeviceIcon', (key: unknown, choice: unknown) => {
    if (sup && devices().setPick(key, choice)) tell()
    return view()
  })
  // Evani.Link's one firewall rule for ours, by its fixed path: Windows asks the owner for the administrator's Yes.
  // Private and Domain networks, as Evani.Link's helper makes it. `publicToo` only on the owner's own click of "Also
  // allow on public networks (this local network only)", under its warning (shared/linkAgent.ts PUBLIC_ALLOW_WARNING):
  // Public networks as well, and only from this PC's own local network: Evani.Link 0.5.3's own `--public-local` (a
  // second, Public-only rule for the local subnet; the plain rule stays as it was). Never without that click.
  handle('linkAgent:allowFirewall', async (opts: unknown) => {
    if (FIREWALL === null) return { ok: false, message: 'There is no Windows firewall rule to add on this computer.' }
    const fw = path.join(binDir(), FIREWALL)
    const agent = path.join(binDir(), AGENT)
    if (!fs.existsSync(fw) || !fs.existsSync(agent)) return { ok: false, message: 'Evani.Link isn’t in place on this PC yet.' }
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`
    const extra = !!opts && (opts as { publicToo?: unknown }).publicToo === true ? ' --public-local' : ''
    const ps = `Start-Process -FilePath ${q(fw)} -ArgumentList ${q(`add --agent "${agent}"${extra}`)} -Verb RunAs -WindowStyle Hidden -Wait`
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 120_000)
    void sup?.recheck()
    return r.code === 0 ? { ok: true, message: '' } : { ok: false, message: 'Windows didn’t allow it (the administrator’s Yes wasn’t given).' }
  })
  // The camera's one-time setup (Evani.Link 0.6.4): only on the owner's click of "Set up the camera" on the card, which
  // shows only when Evani.Link says it is needed here (not set up, another component version, or unsafe). Windows asks
  // for the administrator's Yes itself, as for the firewall rule; nothing is installed any other way (REPO-42), and
  // Windows asks again only when the camera component's own version changes. `install` copies the component carried
  // inside the program into Program Files and registers it; the agent itself never asks for administrator rights.
  handle('linkAgent:setUpCamera', async () => {
    if (process.platform !== 'win32' || !CAMERA_SETUP) return { ok: false, message: 'Using another PC’s camera needs Windows 11.' }
    const exe = path.join(binDir(), CAMERA_SETUP)
    if (!fs.existsSync(exe)) return { ok: false, message: 'Evani.Link’s camera setup isn’t in place on this PC yet. Restart & update brings it.' }
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`
    const ps = `$p = Start-Process -FilePath ${q(exe)} -ArgumentList 'install' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 180_000)
    void sup?.recheck()
    if (r.code === 0) return { ok: true, message: CAMERA_SETUP_DONE }
    // Start-Process says "canceled by the user" when the Windows box got No; the setup itself exits 1 with its reason.
    log(`[evani-link] camera setup: exit ${r.code}`)
    return { ok: false, message: /cancel/i.test(r.out) ? CAMERA_SETUP_REFUSED : 'The camera couldn’t be set up on this PC. Try again, or check that Windows 11 is up to date.' }
  })
  // A Mac: macOS's own page for one permission (Screen Recording, Accessibility or Local Network), only on the owner's
  // click of its Open button. Asking first makes macOS list Evani.App there (and show its own question): Accessibility
  // through macOS's prompt, Screen Recording by one look at the screens' list (a 1×1 picture, nothing kept). Evani.App
  // never changes a permission itself; the card reads them again as the owner comes back.
  handle('linkAgent:openMacSettings', async (key: unknown) => {
    if (process.platform !== 'darwin' || !isMacPermissionKey(key)) return { ok: false }
    try {
      if (key === 'accessibility' && !systemPreferences.isTrustedAccessibilityClient(false)) systemPreferences.isTrustedAccessibilityClient(true)
      if (key === 'screen' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => [])
    } catch {}
    await shell.openExternal(MAC_PERMISSION_PANES[key])
    return { ok: true }
  })
  // Windows' own page for the network's type (Public or Private): the owner changes it there himself; Evani.App never
  // changes network settings. The card looks again a little later.
  handle('linkAgent:openNetworkSettings', async () => {
    const wifi = sup?.view().publicNetwork?.wifi === true
    await shell.openExternal(wifi ? 'ms-settings:network-wifi' : 'ms-settings:network-ethernet')
    setTimeout(() => void sup?.recheck(), 30_000).unref()
    return { ok: true }
  })
}

// This PC's network type and whether a firewall rule lets ours in on Public networks: read only, hidden, no
// administrator rights. Only when a network is marked Public is the rule read (that part takes a few seconds).
const NETWORK_CHECK = (agent: string): string =>
  [
    "$ErrorActionPreference='Stop'",
    "$p=@(Get-NetConnectionProfile | Where-Object { $_.NetworkCategory -eq 'Public' } | Select-Object -First 1)",
    "if (-not $p.Count) { '{\"public\":false}'; exit 0 }",
    `$a='${agent.replace(/'/g, "''")}'`,
    "$r=@(Get-NetFirewallApplicationFilter -Program $a -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | ForEach-Object { $_.Profile.ToString() })",
    "@{ public=$true; name=[string]$p[0].Name; wifi=([string]$p[0].InterfaceAlias -match 'wi-?fi|wlan|wireless'); profiles=@($r) } | ConvertTo-Json -Compress"
  ].join('; ')

async function networkCheck() {
  if (process.platform !== 'win32') return null
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', NETWORK_CHECK(path.join(binDir(), AGENT))], 30_000)
  return r.code === 0 ? parseNetworkCheck(r.out) : undefined
}

export function startLinkAgent(o: { headless: boolean; log: (line: string) => void }): void {
  log = o.log
  reasonUnsupported = unsupported(o.headless)
  if (reasonUnsupported) return
  const takeOverAllowed = !o.headless && !isSideBySide() && process.env.EVANI_SHELL === '1' && !process.env.EVANI_LINK_CONFIG_DIR
  const enabled = enabledNow()
  sup = new LinkAgentSupervisor({
    enabled,
    configDir: linkConfigDir(),
    bundle,
    ourExe: () => path.join(binDir(), AGENT),
    copyIsCurrent,
    install,
    start: startAgent,
    stopRequest,
    kill: (pid) => {
      try {
        process.kill(pid)
      } catch {}
    },
    alive,
    readText,
    api: () => {
      const ep = readLinkEndpoint(linkConfigDir(), (f) => fs.readFileSync(f, 'utf8'))
      return ep ? makeLinkApi(ep, 3000) : null
    },
    takeOver: { allowed: takeOverAllowed, disableAutostart, closeTray },
    lastError,
    inputOff,
    inputBack,
    sharingNote,
    restoreGate: async () => (restoreGate ? restoreGate() : { ok: false, why: 'the Evani.Link setup isn’t ready yet' }),
    network: networkCheck,
    log: (l) => log(l),
    changed: () => {
      if (sup) rememberPeers(sup.view(), devices())
      tell()
      followView()
    },
    now: () => Date.now()
  })
  onLinkSpeed(speedChanged)
  // A moment after start-up, never in its way (no synchronous child process anywhere here).
  setTimeout(() => {
    void sup?.begin(enabled)
    readThisPcOnce()
  }, 4000).unref()
}

// Restart & update: ours keeps running through it.
export function linkAgentLeaveRunning(): void {
  leftRunning = true
  linkViewClose()
  sup?.leaveRunning()
}

// A real Quit: ours is asked to stop, by a detached call that finishes after Evani.App has gone.
export function linkAgentOnQuit(): void {
  linkViewClose()
  if (leftRunning || !sup) return
  sup.stopForQuit((pid) => {
    const cli = path.join(binDir(), CLI)
    if (!fs.existsSync(cli)) return
    if (macStartProblemNow(CLI)) {
      // A Mac whose command line failed its check: ours is stopped by its own process id instead.
      try {
        process.kill(pid, 'SIGTERM')
      } catch {}
      return
    }
    try {
      spawn(cli, [...folderArgs(), 'agent', 'stop'], { detached: true, stdio: 'ignore', windowsHide: true, env: agentEnv() }).unref()
    } catch {}
  })
}
