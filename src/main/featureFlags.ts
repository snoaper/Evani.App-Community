// The switches' files and signatures (the rules and who wins: src/shared/featureFlags.ts). Read
// live: a change to any of the files counts within LIVE_MS, with no restart. Nothing here ever turns
// a switch on by itself; it only turns one off (tripSwitch, or a crash in a feature's first minutes).
// The one exception puts back what it turned off by mistake: once, a crash trip the rule before P1 got
// wrong (repairFalseTrips, with an audit line); `flags untrip` in rust-shell/safety/safety-net.mjs is
// the supported way to turn any other trip back on.
//
//   <data>/safety/flags.json           the signed switches (Ed25519; keys: rust-shell/safety/flags-keys.json)
//   <data>/safety/flags-local.json     the owner's own override
//   <data>/safety/flags-auto-off.json  switches that tripped off (a watch fired, or a crash)
//   <data>/safety/flags-running.json   this run's switched-on features (removed on a clean close);
//                                      left behind by a crash, it is how the next start knows which
//                                      feature to switch off; a deliberate quit marks it (stoppingAt)
//   <data>/safety/flags-first-run.json each switch's first-ever run in each mode (P1): the crash check
//                                      counts its 3 minutes from that, not from each start
//   <data>/logs/switches.log           one line per start and per trip: what each switch is, and why
//
// Safe mode (EVANI_SAFE_MODE=1, from the emergency window) turns every switch off for that run.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { app } from 'electron'
import { FIRST_FIXES, FLAGS, FLAG_NAMES, cleanAutoOff, cleanFirstRuns, cleanOwner, crashedFeatures, falseTrips, firstRunOf, firstRunsFromLog, readSigned, resolveAll, type FirstRuns, type FlagMode, type FlagState, type RunningRecord } from '../shared/featureFlags'
import keysFile from '../../rust-shell/safety/flags-keys.json' with { type: 'json' }
import { selfBuilt } from './shellSelfBuild'

// A hidden test copy, as health.ts's `headless` says (read when the keys are, by which time health.ts
// has applied the EVANI_* aliases). Not imported from health.ts: the first fixes read their switches
// here from modules (the helpers' hooks, Next steps) that must load without the app's start-up code.
const headless = (): boolean => process.argv.includes('--smoke-test') || process.env.VIBEDECK_HEADLESS === '1'

const HEARTBEAT_MS = 20_000
// How fresh a read is: a change to a switch file counts within this, with no restart.
const LIVE_MS = 2_000

const dir = () => path.join(app.getPath('userData'), 'safety')
const file = (name: string) => path.join(dir(), name)

function readJson(f: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(f: string, v: unknown): void {
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const tmp = `${f}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(v, null, 2))
    fs.renameSync(tmp, f)
  } catch {
    // A switch file that can't be written: the switch keeps its current state.
  }
}

const logFile = () => path.join(app.getPath('userData'), 'logs', 'switches.log')

function logLine(line: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true })
    fs.appendFileSync(logFile(), `${new Date().toISOString()} ${line}\n`)
  } catch {
    // The log is a nicety.
  }
}

const readLog = (): string => {
  try {
    return fs.readFileSync(logFile(), 'utf8')
  } catch {
    return ''
  }
}

// Each switch's first-ever run in each mode (P1). Read once; a data folder without the file yet (the first start
// with P1) starts it from logs/switches.log's start lines.
let firstRuns: FirstRuns | null = null
function loadFirstRuns(): FirstRuns {
  if (firstRuns) return firstRuns
  const raw = readJson(file('flags-first-run.json'))
  if (raw) firstRuns = cleanFirstRuns(raw)
  else {
    firstRuns = firstRunsFromLog(readLog())
    writeJson(file('flags-first-run.json'), { first: firstRuns, seededFromLog: new Date().toISOString() })
  }
  return firstRuns
}

// The keys the app trusts: the owner's (flags-keys.json), plus a test copy's throwaway key.
function trustedKeys(): Map<string, crypto.KeyObject> {
  const keys = new Map<string, crypto.KeyObject>()
  const list = [...((keysFile as { keys?: { id: string; publicKey: string }[] }).keys ?? [])]
  if (headless() && process.env.EVANI_FLAGS_TEST_KEY) {
    try {
      const k = JSON.parse(process.env.EVANI_FLAGS_TEST_KEY) as { id: string; publicKey: string }
      if (k?.id && k?.publicKey) list.push(k)
    } catch {
      // Not a key.
    }
  }
  for (const k of list) {
    try {
      keys.set(k.id, crypto.createPublicKey({ key: Buffer.from(k.publicKey, 'base64'), format: 'der', type: 'spki' }))
    } catch {
      // A damaged key is never trusted.
    }
  }
  return keys
}

export const safeMode = (): boolean => process.env.EVANI_SAFE_MODE === '1'

// A customer's copy: an installed build that isn't self-built from the repo (the owner's is). Its
// watch-only switches default to off (defaultMode in src/shared/featureFlags.ts).
const downloaded = (): boolean => {
  try {
    return app.isPackaged && !selfBuilt()
  } catch {
    return true
  }
}

let cache: { at: number; states: FlagState[]; signed: string } | null = null
const running: RunningRecord = { pid: process.pid, aliveAt: new Date().toISOString(), features: [] }
let heartbeat: NodeJS.Timeout | null = null

function load(force = false): { states: FlagState[]; signed: string } {
  if (!force && cache && Date.now() - cache.at < LIVE_MS) return cache
  const keys = trustedKeys()
  const signed = readSigned(readJson(file('flags.json')), (keyId, bytes, signature) => {
    const key = keys.get(keyId)
    if (!key) return false
    try {
      return crypto.verify(null, Buffer.from(bytes, 'utf8'), key, Buffer.from(signature, 'base64'))
    } catch {
      return false
    }
  })
  const states = resolveAll({ safeMode: safeMode(), owner: cleanOwner(readJson(file('flags-local.json'))), autoOff: cleanAutoOff(readJson(file('flags-auto-off.json'))), signed: signed.flags, downloaded: downloaded() })
  cache = { at: Date.now(), states, signed: signed.why }
  return cache
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const describe = (s: FlagState[]) => s.map((f) => `${f.name}=${f.mode} (${f.source}${f.why ? `: ${f.why}` : ''})`).join('; ')

// At start: a feature that crashed the last run in its first minutes trips off; then the switches are
// read and logged. Never throws.
export function flagsInit(): FlagState[] {
  try {
    // This run's own record (a switch read before start-up got here) is never a crash.
    const last = readJson(file('flags-running.json')) as RunningRecord | null
    if (last && last.pid !== process.pid) {
      const crashed = crashedFeatures(last, (pid) => alive(pid), loadFirstRuns())
      for (const c of crashed) tripSwitch(c.name, c.why)
      fs.rmSync(file('flags-running.json'), { force: true })
    }
  } catch {
    // Nothing to decide.
  }
  try {
    repairFalseTrips()
  } catch {
    // Left as it is; the safety-net tool can still turn one back on (flags untrip).
  }
  const { states, signed } = load(true)
  logLine(`${safeMode() ? '[safe mode] ' : ''}${describe(states)}; signed file: ${signed}`)
  // A clean close removes this run's record; a crash leaves it for the next start.
  process.once('exit', (code) => {
    if (code === 0) fs.rmSync(file('flags-running.json'), { force: true })
  })
  // A deliberate quit (Quit, Restart & update, Windows shutting down) is marked, so the shell ending the app side
  // after its grace isn't taken for a crash at the next start.
  try {
    app.on('before-quit', markStopping)
  } catch {
    // No app events (a test harness): an unclean end then counts as before.
  }
  return states
}

// The shell gives the app side 3 s after asking it to quit, then ends it (shell.rs), which exits uncleanly. A quit
// that was called off keeps the heartbeat moving, so after QUIT_GRACE_MS its end is judged as any other.
function markStopping(): void {
  if (!running.features.length) return
  running.stoppingAt = new Date().toISOString()
  running.aliveAt = running.stoppingAt
  writeJson(file('flags-running.json'), running)
}

// Once per old crash trip: the trips the rule before P1 got wrong (the 2026-10-30 twelve) are turned back on, each
// with an audit line in logs/switches.log; any other is marked checked and stays off. Never throws.
function repairFalseTrips(): void {
  const off = cleanAutoOff(readJson(file('flags-auto-off.json')))
  if (!Object.values(off).some((e) => !e.checked)) return
  const { untrip, keep } = falseTrips(off, readLog())
  if (!untrip.length && !keep.length) return
  for (const u of untrip) delete off[u.name]
  for (const k of keep) off[k] = { ...off[k], checked: new Date().toISOString() }
  writeJson(file('flags-auto-off.json'), off)
  cache = null
  for (const u of untrip) logLine(`[untripped] ${u.name} turned back on at start: ${u.why}`)
}

// A switch's mode now (read live). A switch in use (on or shadow) away from its default is recorded
// as running, for the crash check above; one at its default (the first fixes, on) is today's normal
// path, so an early crash is never put down to it.
export function switchMode(name: string): FlagMode {
  if (!FLAG_NAMES.has(name)) return 'off'
  const s = load().states.find((x) => x.name === name)
  const mode = s?.mode ?? 'off'
  // Only the first fixes at their default are today's normal path; a pure shadow at its default is a new path.
  const atDefault = mode === FLAGS.find((f) => f.name === name)?.default && FIRST_FIXES.some((f) => f.name === name)
  if (mode !== 'off' && !atDefault && !running.features.some((f) => f.name === name && f.mode === mode)) {
    const now = new Date().toISOString()
    // Its first-ever run in this mode, kept across runs (P1): the crash check counts from that.
    const first = loadFirstRuns()
    let firstAt = firstRunOf(first, name, mode)
    if (!firstAt) {
      firstAt = now
      ;(first[name] ??= {})[mode as 'on' | 'shadow'] = now
      writeJson(file('flags-first-run.json'), { first })
    }
    running.features.push({ name, at: now, mode, firstAt })
    running.aliveAt = now
    writeJson(file('flags-running.json'), running)
    heartbeat ??= setInterval(() => {
      running.aliveAt = new Date().toISOString()
      writeJson(file('flags-running.json'), running)
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
  }
  return mode
}

export const isOn = (name: string): boolean => switchMode(name) === 'on'
export const isShadow = (name: string): boolean => switchMode(name) === 'shadow'

// A step's own watch fired (its store can't write, its invariant broke, too many differences): the
// switch goes off by itself until the owner turns it on again. Recorded with the reason.
export function tripSwitch(name: string, why: string): void {
  if (!FLAG_NAMES.has(name)) return
  const off = cleanAutoOff(readJson(file('flags-auto-off.json')))
  if (off[name]) return
  off[name] = { at: new Date().toISOString(), why }
  writeJson(file('flags-auto-off.json'), off)
  cache = null
  logLine(`[tripped] ${name} switched itself off: ${why}`)
}

export function flagsSummary(): { safeMode: boolean; signed: string; states: FlagState[] } {
  const { states, signed } = load(true)
  return { safeMode: safeMode(), signed, states }
}

export { FLAGS }
