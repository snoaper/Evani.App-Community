// Evani.App's adapter around quest-dev (src/vendor/quest-dev: a copy of its 2.5.3 release, unchanged,
// MIT; see src/vendor/quest-dev/VENDORED.md). It runs in a small hidden process of its own, one per
// request, never inside Evani.App: quest-dev is a command-line tool, and its code ends the process
// it runs in when something fails, prints to the console and starts `adb` from PATH in a window.
// Here that is all harmless:
//   - a failed step ends only this process's work and comes back as a plain result;
//   - `adb` is the one Evani.App already uses (the request names it), started hidden, always for the
//     one headset the request names;
//   - every adb command is checked first (questAdbPolicy.mjs): reading, the preview link, opening
//     the one page and the headset's own screenshot. Nothing else reaches the headset.
//
// One request on standard input, as JSON:
//   { action: 'status', serial, adb }
//   { action: 'open', serial, adb, url, port, settleMs?, pageWaitMs? }
//   { action: 'capture', serial, adb, dir }
// One answer on standard output: a line that starts with RESULT_MARK, then JSON.
//
// What it uses of quest-dev: getBatteryInfo and checkQuestAwake (battery and awake, from dumpsys);
// resolveCdpPort, ensurePortForwarding (adb reverse, made once, and the browser's debugging link),
// launchBrowser (am start … VIEW … com.oculus.browser), waitForPanelComposited and
// refreshCDPForwarding; screenshotCommand (the headset's capture service, waiting for the whole file).
// What is Evani.App's own: asking the page whether it loaded and whether VR is available.
//
// Tests: tests/questDevices.test.mjs runs it against a stand-in adb (tests/fixtures/fake-quest-adb.mjs).

import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { adbStepAllowed, QUEST_BROWSER, shellQuote, withSerial } from './questAdbPolicy.mjs'

export const RESULT_MARK = '@@evani-quest@@'

class Exit extends Error {
  constructor(code) {
    super(`quest-dev stopped (code ${code})`)
    this.code = code
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const realExit = process.exit.bind(process)
// The one answer, then the end (only once the answer has left: a pipe is written in the background).
let answered = false
function finish(result) {
  if (answered) return
  answered = true
  process.stdout.write(`${RESULT_MARK}${JSON.stringify(result)}\n`, () => realExit(0))
}

function readRequest() {
  return new Promise((resolve, reject) => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => (text += d))
    process.stdin.on('end', () => {
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('no request'))
      }
    })
    process.stdin.on('error', reject)
  })
}

// quest-dev's world, made safe before any of its code loads.
function prepare(req, log, blocked) {
  const realSpawn = childProcess.spawn
  const script = /\.[cm]?js$/i.test(req.adb) // a stand-in adb in tests
  childProcess.spawn = function (command, args, options) {
    const list = Array.isArray(args) ? args.map(String) : []
    const opts = { ...((Array.isArray(args) ? options : args) ?? {}), windowsHide: true }
    if (command !== 'adb') {
      blocked.push(String(command))
      throw new Error(`only adb runs here, not ${command}`)
    }
    const full = withSerial(list, req.serial)
    const why = adbStepAllowed(full, req)
    if (why) {
      blocked.push(full.join(' '))
      throw new Error(`not sent to the headset: ${why}`)
    }
    return script ? realSpawn(process.execPath, [req.adb, ...full], opts) : realSpawn(req.adb, full, opts)
  }
  syncBuiltinESMExports()
  // quest-dev looks adb up on PATH before some commands.
  if (path.isAbsolute(req.adb)) process.env.PATH = `${path.dirname(req.adb)}${path.delimiter}${process.env.PATH ?? ''}`
  process.exit = (code) => {
    throw new Exit(code ?? 0)
  }
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = (...a) => void log.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '))
}

// ---- Awake and battery (quest-dev: dumpsys battery, dumpsys power) ----

async function readStatus(adb) {
  let battery = null
  try {
    battery = await adb.getBatteryInfo()
  } catch {
    // adb couldn't read it: then nothing is known about awake either
    return { awake: null, battery: null }
  }
  let awake = null
  try {
    await adb.checkQuestAwake() // ends the run when the display is off
    awake = true
  } catch (e) {
    awake = e instanceof Exit ? false : null
  }
  return { awake, battery }
}

// ---- The page, asked through the browser's debugging link (Evani.App's own) ----

const sameAddress = (a, b) => String(a).replace(/\/$/, '') === String(b).replace(/\/$/, '')

const PAGE_QUESTION = `(async () => {
  let vr = null
  try { vr = navigator.xr ? await Promise.race([navigator.xr.isSessionSupported('immersive-vr'), new Promise((r) => setTimeout(() => r(null), 3000))]) : false } catch { vr = null }
  return { ready: document.readyState, title: String(document.title).slice(0, 120), secure: !!window.isSecureContext, xr: !!navigator.xr, vr }
})()`

function askPage(wsUrl) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') return reject(new Error('no WebSocket'))
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // gone
      }
      reject(new Error('the page did not answer'))
    }, 6000)
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('no debugging link'))
    }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: PAGE_QUESTION, awaitPromise: true, returnByValue: true } }))
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data))
      if (msg.id !== 1) return
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // gone
      }
      const value = msg.result?.result?.value
      if (value && typeof value === 'object') resolve(value)
      else reject(new Error('the page gave no answer'))
    }
  })
}

async function inspectPage(cdpPort, url, waitMs) {
  const deadline = Date.now() + waitMs
  let found = false
  let seen = null
  let others = []
  do {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
      const pages = (Array.isArray(tabs) ? tabs : []).filter((t) => t && (t.type ?? 'page') === 'page')
      others = pages.map((t) => String(t.url ?? '')).slice(0, 5)
      const tab = pages.find((t) => sameAddress(t.url, url))
      found = !!tab
      if (tab?.webSocketDebuggerUrl) {
        seen = await askPage(tab.webSocketDebuggerUrl).catch(() => seen)
        if (seen?.ready === 'complete') break
      }
    } catch {
      // the link isn't up yet
    }
    await sleep(700)
  } while (Date.now() < deadline)
  return { found, loaded: seen?.ready === 'complete', title: seen?.title ?? '', secure: seen?.secure ?? null, vr: seen ? seen.vr : null, checked: !!seen, tabs: found ? [] : others }
}

// ---- Open the preview (quest-dev: reverse, launch, wait for the panel) ----

async function open(adb, req, log) {
  const status = await readStatus(adb)
  // Launched onto a sleeping display the browser gets no panel and never recovers by itself.
  if (status.awake === false) return { ok: false, step: 'asleep', ...status }
  let cdpPort = 0
  try {
    cdpPort = await adb.resolveCdpPort(req.serial)
    await adb.ensurePortForwarding(req.port, QUEST_BROWSER, cdpPort)
  } catch (e) {
    return { ok: false, step: 'link', ...status, detail: e instanceof Exit ? log.slice(-3).join(' ') : String(e?.message ?? e) }
  }
  const linked = { port: req.port, cdpPort }
  let launched = false
  try {
    launched = await adb.launchBrowser(shellQuote(req.url), QUEST_BROWSER)
  } catch {
    launched = false
  }
  if (!launched) return { ok: false, step: 'launch', ...status, ...linked, detail: log.slice(-2).join(' ') }
  // One look, no relaunch: a relaunch can't wake a headset nobody is wearing.
  let showing = { ok: false, error: '' }
  try {
    showing = await adb.waitForPanelComposited(QUEST_BROWSER, { tries: 1, timeoutMs: req.settleMs ?? 12_000, pollMs: 1500 })
  } catch (e) {
    showing = { ok: false, error: String(e?.message ?? e) }
  }
  if (!showing.ok) {
    const after = await readStatus(adb)
    return { ok: false, step: after.awake === false ? 'asleep' : 'not-showing', ...after, ...linked, launched: true }
  }
  let page = null
  try {
    if (await adb.refreshCDPForwarding(QUEST_BROWSER, cdpPort)) page = await inspectPage(cdpPort, req.url, req.pageWaitMs ?? 10_000)
  } catch {
    page = null
  }
  return { ok: true, step: 'opened', ...status, ...linked, launched: true, page }
}

// ---- A picture (quest-dev: the headset's capture service, waiting for the whole file) ----

async function capture(req, log) {
  fs.mkdirSync(req.dir, { recursive: true })
  const before = new Set(fs.readdirSync(req.dir))
  const shot = await import('../vendor/quest-dev/build/commands/screenshot.js')
  try {
    await shot.screenshotCommand(req.dir, undefined)
  } catch (e) {
    const said = log.join(' ')
    const step = /display is off/i.test(said) ? 'asleep' : /file transfer not authorized/i.test(said) ? 'files' : /not created or is incomplete/i.test(said) ? 'no-picture' : 'failed'
    return { ok: false, step, detail: e instanceof Exit ? '' : String(e?.message ?? e) }
  }
  const file = fs.readdirSync(req.dir).find((n) => !before.has(n) && /\.jpe?g$/i.test(n))
  return file ? { ok: true, step: 'captured', file: path.join(req.dir, file) } : { ok: false, step: 'no-picture' }
}

async function main() {
  const log = []
  const blocked = []
  let result
  // quest-dev ending its run from inside a callback, or anything else nobody caught: still one plain answer.
  const lost = (e) => finish({ ok: false, step: 'failed', detail: String(e?.message ?? e).slice(0, 300), ...(blocked.length ? { blocked } : {}) })
  process.on('uncaughtException', lost)
  process.on('unhandledRejection', lost)
  try {
    const req = await readRequest()
    if (!req || typeof req.serial !== 'string' || !req.serial || typeof req.adb !== 'string' || !req.adb) throw new Error('the request names no headset')
    prepare(req, log, blocked)
    const adb = await import('../vendor/quest-dev/build/utils/adb.js')
    adb.setAdbDevice(req.serial)
    if (req.action === 'status') result = { ok: true, step: 'status', ...(await readStatus(adb)) }
    else if (req.action === 'open') result = await open(adb, req, log)
    else if (req.action === 'capture') result = await capture(req, log)
    else throw new Error('unknown request')
  } catch (e) {
    result = { ok: false, step: 'failed', detail: String(e?.message ?? e).slice(0, 300) }
  }
  finish({ ...result, ...(blocked.length ? { blocked } : {}) })
}

void main()
