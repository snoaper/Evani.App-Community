// Starts Evani.App's main-process code (the electron-vite build, unchanged)
// as a Node sidecar of the Rust shell (rust-shell/DECISIONS.md, S1-S8).
//
//   1. Refuses to start without a profile (VIBEDECK_PROFILE), or on Evani.App's
//      real one unless the shell says this is an installed copy's normal run
//      (EVANI_PROFILE_REAL=1, S5). Refuses a Node major other than the pin
//      (EVANI_NODE_PIN) unless EVANI_NODE was given (EVANI_NODE_EXPLICIT=1, S4).
//   2. require('electron') resolves to electron-main-shim.cjs (shim/*.cjs).
//   3. Connects to the shell (localhost TCP, a token in the first line), then
//      newline-delimited JSON both ways. Bytes and dates survive the trip as
//      {__evani:'bytes',b64} and {__evani:'date',v} (Electron's IPC is a
//      structured clone; JSON alone would lose them). The link's calls, asks
//      and notes (link.cjs) are on globalThis.__evaniBridge: call(op, args),
//      onAsk(kind, fn), on(kind, fn).
//   4. Loads EVANI_SIDECAR_MAIN, then says the app is ready (app 'ready').
//
// Run standalone (no shell) for a quick look:  EVANI_BRIDGE_PORT=<a test server>.

'use strict'
const Module = require('node:module')
const net = require('node:net')
const path = require('node:path')
const { createLink } = require('./link.cjs')

// ---- 1. The profile and the Node it runs on ----

const env = process.env
const profile = env.VIBEDECK_PROFILE
const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(require('node:os').homedir(), 'Library', 'Application Support') : path.join(require('node:os').homedir(), '.config'))
const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)).replace(/[\\/]+$/, '')
const smoke = process.argv.includes('--smoke-test')
const headless = smoke || env.VIBEDECK_HEADLESS === '1'
// The shell's rule (config.rs choose_profile): only an installed copy's normal
// run may use the real profile, and only the shell says so.
const realAllowed = env.EVANI_PROFILE_REAL === '1' && env.EVANI_SHELL_PACKAGED === '1' && !headless
const isReal = !!profile && ['Evani.App', 'VibeDeck', 'evani'].some((n) => norm(path.join(appData, n)) === norm(profile))
if (!profile || (isReal && !realAllowed)) {
  console.error('[sidecar] VIBEDECK_PROFILE must be a test profile (not Evani.App’s real one): not starting')
  process.exit(2)
}
// Never work inside the install folder (the shell starts the sidecar in
// resources/app): every child inherits it, and one that outlives Evani.App
// would stop the next update from moving the folder (cwd-guard.cjs).
const root0 = env.EVANI_SHELL_ROOT || process.cwd()
const cwdGuard = require('./cwd-guard.cjs')
const movedTo = cwdGuard.leaveInstallFolder({ installDir: cwdGuard.installDirOf(env), to: profile })
if (movedTo) {
  console.error(`[sidecar] working folder: ${movedTo} (not the install folder)`)
  if (!env.EVANI_SHELL_ROOT) env.EVANI_SHELL_ROOT = root0
}
const pin = env.EVANI_NODE_PIN || ''
const major = (v) => String(v).replace(/^v/, '').split('.')[0]
if (pin && major(pin) !== major(process.versions.node) && env.EVANI_NODE_EXPLICIT !== '1') {
  console.error(`[sidecar] runs on Node ${pin} (rust-shell/node-pin.json), not ${process.versions.node}: not starting. Run node rust-shell/scripts/fetch-node.mjs, or set EVANI_NODE to choose another Node.`)
  process.exit(2)
}
const given = env.EVANI_NODE_EXPLICIT === '1' ? ', EVANI_NODE given' : ''
console.error(`[sidecar] Node ${process.versions.node}${pin ? ` (pin ${pin}${given})` : ''}${smoke ? ', smoke test' : ''}`)

// ---- 3. The link to the shell ----

const port = Number(process.env.EVANI_BRIDGE_PORT)
const token = process.env.EVANI_BRIDGE_TOKEN ?? ''
const root = process.env.EVANI_SHELL_ROOT || process.cwd()
const mainFile = process.env.EVANI_SIDECAR_MAIN
if (!port || !mainFile) {
  console.error('[sidecar] EVANI_BRIDGE_PORT and EVANI_SIDECAR_MAIN are required')
  process.exit(2)
}

// JSON with bytes and dates kept (the replacer sees the original through `this`).
function replacer(key, value) {
  const orig = this[key]
  if (orig instanceof Date) return { __evani: 'date', v: orig.getTime() }
  if (ArrayBuffer.isView(orig)) return { __evani: 'bytes', b64: Buffer.from(orig.buffer, orig.byteOffset, orig.byteLength).toString('base64') }
  if (orig instanceof ArrayBuffer) return { __evani: 'bytes', b64: Buffer.from(orig).toString('base64') }
  if (typeof orig === 'bigint') return Number(orig)
  if (orig instanceof Map) return Object.fromEntries(orig)
  if (orig instanceof Set) return [...orig]
  if (orig instanceof Error) return { name: orig.name, message: orig.message, stack: orig.stack }
  return value
}
function reviver(_key, value) {
  if (value && typeof value === 'object' && typeof value.__evani === 'string') {
    if (value.__evani === 'bytes') return new Uint8Array(Buffer.from(value.b64, 'base64'))
    if (value.__evani === 'date') return new Date(value.v)
  }
  return value
}

const socket = net.connect({ host: '127.0.0.1', port })
socket.setNoDelay(true)
let welcomed = false
const early = []
// `done` (optional) runs once the line has been handed to the socket, so a
// last message (exit, quit) is out before process.exit (shim/app.cjs).
function send(msg, done) {
  if (msg?.t === 'create-window') windowAsked()
  let line
  try {
    line = JSON.stringify(msg, replacer)
  } catch (e) {
    // Something that can't be sent (a cycle...): Electron would throw "An object could not be cloned".
    if (msg?.t === 'call') throw new Error(`${msg.op}: An object could not be cloned.`)
    console.error(`[sidecar] couldn't send ${msg?.t} ${msg?.channel ?? msg?.kind ?? ''}: ${e.message}`)
    if (msg?.t === 'result' || msg?.t === 'app-result') line = JSON.stringify({ t: msg.t, ...(msg.win ? { win: msg.win } : {}), id: msg.id, ok: false, error: 'Error: An object could not be cloned.' })
    // The shell is waiting for an answer: null rather than nothing.
    else if (msg?.t === 'answer') line = JSON.stringify({ t: 'answer', id: msg.id, value: null })
    else {
      if (done) setImmediate(done)
      return
    }
  }
  if (!welcomed) {
    early.push(line)
    if (done) setImmediate(done)
  } else socket.write(line + '\n', done ? () => done() : undefined)
}

const link = createLink({ send })
// What reached the sidecar from the page (checks: the allow-list refuses
// before anything gets here).
const received = { invoke: 0, send: 0, channels: Object.create(null) }
const count = (how, channel) => {
  received[how]++
  const k = `${how} ${channel}`
  received.channels[k] = (received.channels[k] ?? 0) + 1
}

globalThis.__evaniBridge = {
  send,
  encode: (v) => v, // send() does the encoding
  headless,
  root,
  // The link to the shell's modules (link.cjs; DECISIONS.md S1).
  call: link.call,
  onAsk: link.onAsk,
  on: link.on,
  received
}

// ---- 2. 'electron' is the shim ----

const shimPath = path.join(__dirname, 'electron-main-shim.cjs')
const resolve = Module._resolveFilename
Module._resolveFilename = function (request, ...rest) {
  if (request === 'electron' || request === 'electron/main' || request === 'electron/common') return shimPath
  return resolve.call(this, request, ...rest)
}
const electron = require(shimPath)
const shell = electron.__shell

// Things Electron's main process has that Node's doesn't. resourcesPath is
// the shell's resources folder (installed: <exe dir>/resources; in this repo
// rust-shell/.tmp-build/resources; config.rs).
process.type = 'browser'
process.resourcesPath = env.EVANI_SHELL_RESOURCES || path.join(root, 'node_modules', 'electron', 'dist', 'resources')

// ---- From the shell ----

let quitTimer = null
async function onMessage(m) {
  if (link.handle(m)) return
  switch (m.t) {
    case 'welcome': {
      welcomed = true
      for (const line of early.splice(0)) socket.write(line + '\n')
      start()
      return
    }
    case 'invoke': {
      count('invoke', m.channel)
      // From one of Evani.App's extra windows (window.cjs AppWindow): m.win names it, and its answer goes back there.
      const win = typeof m.win === 'string' ? m.win : undefined
      const back = win ? { t: 'app-result', win } : { t: 'result' }
      try {
        const value = await shell.invoke(m.channel, Array.isArray(m.args) ? m.args : [], win)
        send({ ...back, id: m.id, ok: true, value })
      } catch (e) {
        send({ ...back, id: m.id, ok: false, error: e instanceof Error ? `${e.name === 'Error' ? 'Error' : e.name}: ${e.message}` : String(e) })
      }
      return
    }
    case 'send':
      count('send', m.channel)
      try {
        shell.send(m.channel, Array.isArray(m.args) ? m.args : [], typeof m.win === 'string' ? m.win : undefined)
      } catch (e) {
        console.error(`[sidecar] ${m.channel}: ${e.message}`)
      }
      return
    case 'window-event': {
      // Its other fields go along (render-process-gone's recovering, visible.rs).
      const { t: _t, name, ...extra } = m
      shell.windowEvent(name, extra)
      return
    }
    case 'theme':
      shell.osTheme(!!m.dark)
      return
    case 'quit':
      // Before-quit handlers run (state saved, chats stopped); then out, whatever they do.
      quitTimer ??= setTimeout(() => process.exit(0), 2500)
      electron.app.quit()
      return
    default:
      console.error(`[sidecar] unknown message from the shell: ${m.t}`)
  }
}

let buf = ''
socket.setEncoding('utf8')
socket.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (!line) continue
    let m
    try {
      m = JSON.parse(line, reviver)
    } catch {
      console.error('[sidecar] unreadable line from the shell')
      continue
    }
    void onMessage(m)
  }
})
socket.on('connect', () => socket.write(JSON.stringify({ t: 'hello', token }) + '\n'))
// The shell gone means the app is gone (it would end us anyway: the app job).
socket.on('close', () => {
  link.close('the shell closed the connection')
  process.exit(0)
})
socket.on('error', (e) => {
  console.error(`[sidecar] link to the shell: ${e.message}`)
  process.exit(1)
})

// ---- 4. The main-process code ----

// Until the window is asked for, an error the app's code doesn't catch (an
// unhandled rejection, an uncaught exception) also goes to the shell as
// 'start-error': if no window follows soon, the shell shows its recovery
// screen with it (shell/src/recovery.rs), never an app running with nothing
// on screen. Node's own handling stays as it was: the exception only
// watches, and the rejection listener ends the process as Node would when it
// is the only one (the app's own, health.ts, decides once it is there).
const errorText = (e) => (e instanceof Error ? e.stack || `${e.name}: ${e.message}` : String(e)).slice(0, 8000)
function onStartRejection(reason) {
  send({ t: 'start-error', kind: 'unhandled rejection', error: errorText(reason) })
  if (process.listenerCount('unhandledRejection') === 1) {
    process.off('unhandledRejection', onStartRejection)
    throw reason
  }
}
function onStartException(e, origin) {
  if (origin !== 'unhandledRejection') send({ t: 'start-error', kind: 'uncaught exception', error: errorText(e) })
}
// var, not let: send() may read it before this line has run.
var watchingStart = false
function watchStart() {
  watchingStart = true
  process.on('unhandledRejection', onStartRejection)
  process.on('uncaughtExceptionMonitor', onStartException)
}
function windowAsked() {
  if (!watchingStart) return
  watchingStart = false
  process.off('unhandledRejection', onStartRejection)
  process.off('uncaughtExceptionMonitor', onStartException)
}

let started = false
async function start() {
  if (started) return
  started = true
  // As Electron runs it: argv[1] is the app, cwd the repo.
  process.argv = [process.argv[0], mainFile, ...process.argv.slice(2)]
  // What the shim needs before the app's code runs (safeStorage's key).
  try {
    await shell.prepare?.()
  } catch (e) {
    console.error(`[sidecar] start-up: ${e.message}`)
  }
  const t0 = Date.now()
  watchStart()
  try {
    require(mainFile)
  } catch (e) {
    windowAsked()
    // The app's code couldn't load (an error at the top level of one of its
    // modules, as 0.2.10's usage pause): no window can come, and before this
    // the error only rejected start(), so the shell waited with nothing on
    // screen. Now the shell hears of it, ends this process at once (none of
    // the half-loaded app's quit handlers run, so nothing is saved over) and
    // shows its recovery screen (shell/src/recovery.rs).
    const text = e instanceof Error ? e.stack || `${e.name}: ${e.message}` : String(e)
    console.error(`[sidecar] the app's code couldn't start: ${text}`)
    send({ t: 'start-failed', error: String(text).slice(0, 8000), loadMs: Date.now() - t0 })
    return
  }
  // Electron fires 'ready' after the main script's first turn.
  setImmediate(() => {
    shell.markReady()
    send({ t: 'ready', loadMs: Date.now() - t0 })
  })
}
