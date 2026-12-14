// Electron's app, net and crashReporter (owner: the data/app worker,
// DECISIONS.md S8; the shell's side is appsys.rs, ops "app.*").
//   single instance  the shell takes it before the sidecar starts (a second
//                    start hands over and ends there); 'second-instance'
//                    comes as the note "app.second-instance" {argv, cwd}
//   links            HKCU\Software\Classes, as Electron writes it (protocol.rs);
//                    isDefaultProtocolClient reads it back with reg.exe
//   relaunch         the shell exe again, after this one has quit
//   getAppMetrics    synchronous in Electron: a cache the shell refreshes
//   crashReporter    local files only: the shell's minidumps and Node's
//                    diagnostic report for the sidecar, in crashDumps/reports

'use strict'
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

function install(ctx) {
  const { bridge, partial } = ctx
  const appEvents = new EventEmitter()
  appEvents.setMaxListeners(200)
  const paths = new Map()
  let ready = false
  let readyResolve
  const readyPromise = new Promise((r) => (readyResolve = r))
  const home = os.homedir()
  const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config'))
  const pkg = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(bridge.root, 'package.json'), 'utf8'))
    } catch {
      return { version: '0.0.0' }
    }
  })()
  let appName = 'Evani.App'
  // The app's exe is the shell's; process.execPath stays the sidecar's Node.
  const shellExe = () => process.env.EVANI_SHELL_EXE || process.execPath
  const packaged = process.env.EVANI_SHELL_PACKAGED === '1'
  const defaultPath = (name) => {
    switch (name) {
      case 'home':
        return home
      case 'appData':
        return appData
      case 'userData':
      case 'sessionData':
        return process.env.VIBEDECK_PROFILE
      case 'temp':
        return os.tmpdir()
      case 'downloads':
        return path.join(home, 'Downloads')
      case 'documents':
        return path.join(home, 'Documents')
      case 'desktop':
        return path.join(home, 'Desktop')
      case 'logs':
        return path.join(process.env.VIBEDECK_PROFILE, 'logs')
      case 'crashDumps':
        return path.join(process.env.VIBEDECK_PROFILE, 'Crashpad')
      case 'exe':
      case 'module':
        return shellExe()
      default:
        return path.join(process.env.VIBEDECK_PROFILE, name)
    }
  }

  // Calls the app may be waiting on before it ends (a relaunch, a link).
  const pending = new Set()
  const track = (p) => {
    const q = Promise.resolve(p).catch((e) => console.error(`[sidecar] ${e?.message ?? e}`))
    pending.add(q)
    q.finally(() => pending.delete(q))
    return q
  }
  // Other modules' calls a quit waits for too (native.cjs: a detached start or kill, such as E.Mesh's and Evani.Link's stops
  // begun in a quit handler, reaches the shell and is answered before the quit line goes; at most afterPending's 2 s).
  ctx.track = track
  const afterPending = (fn) => {
    if (!pending.size) return fn()
    const t = setTimeout(fn, 2000)
    Promise.allSettled([...pending]).then(() => {
      clearTimeout(t)
      fn()
    })
  }

  // ---- Single instance ----
  let held = true
  const early = [] // second starts before 'ready'
  function secondInstance(m) {
    const argv = Array.isArray(m?.argv) ? m.argv.map(String) : []
    const cwd = typeof m?.cwd === 'string' ? m.cwd : ''
    if (!ready) return early.push({ argv, cwd })
    const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    appEvents.emit('second-instance', e, argv, cwd, {})
  }
  ctx.on('app.second-instance', secondInstance)

  // ---- evani:// links (Electron's launch command, browser_win.cc) ----
  const pendingSets = new Map() // protocol -> command, until the shell has written it
  // Each argument quoted as Chromium's CommandLine does (QuoteForCommandLineToArgvW).
  const quoteArg = (a) => {
    if (!/[ \\"]/.test(a)) return a
    let out = '"'
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '\\') {
        let end = i + 1
        while (end < a.length && a[end] === '\\') end++
        const n = end - i
        out += '\\'.repeat(end === a.length || a[end] === '"' ? n * 2 : n)
        i = end - 1
      } else if (a[i] === '"') out += '\\"'
      else out += a[i]
    }
    return out + '"'
  }
  const linkCommand = (exe, args) => {
    const list = Array.isArray(args) ? args.map(String) : []
    return list.length ? `"${exe || shellExe()}" ${list.map(quoteArg).join(' ')} "%1"` : `"${exe || shellExe()}" "%1"`
  }
  // A copy that isn't installed may only use throwaway schemes (protocol.rs says the same).
  const mayRegister = (p) => process.platform === 'win32' && typeof p === 'string' && /^[a-z][a-z0-9+.-]*$/i.test(p) && (packaged || p.startsWith('evani-test-'))
  function registered(protocol) {
    const r = spawnSync('reg.exe', ['query', `HKCU\\Software\\Classes\\${protocol}\\shell\\open\\command`, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    if (r.status !== 0) return ''
    const line = String(r.stdout).split(/\r?\n/).find((l) => /\sREG_(EXPAND_)?SZ\s/.test(l))
    return line ? line.replace(/^.*?\sREG_(EXPAND_)?SZ\s+/, '').trim() : ''
  }
  function setAsDefaultProtocolClient(protocol, exe, args) {
    if (!mayRegister(protocol)) return false
    const command = linkCommand(exe, args)
    pendingSets.set(protocol, command)
    track(ctx.call('app.protocol.set', { protocol, command })).finally(() => {
      if (pendingSets.get(protocol) === command) pendingSets.delete(protocol)
    })
    return true
  }
  function isDefaultProtocolClient(protocol, exe, args) {
    if (!mayRegister(protocol)) return false
    const want = linkCommand(exe, args)
    if (pendingSets.has(protocol)) return pendingSets.get(protocol) === want
    return registered(protocol) === want
  }
  function removeAsDefaultProtocolClient(protocol, exe, args) {
    if (!isDefaultProtocolClient(protocol, exe, args)) return false
    const command = linkCommand(exe, args)
    pendingSets.delete(protocol)
    track(ctx.call('app.protocol.remove', { protocol, command }))
    return true
  }

  // ---- getAppMetrics: Electron's is synchronous, so a cache ----
  let metrics = []
  let metricsAt = 0
  let metricsBusy = false
  function refreshMetrics() {
    if (metricsBusy) return
    metricsBusy = true
    ctx
      .call('app.metrics', { utility: ctx.utilityPids?.() ?? [] })
      .then((list) => {
        if (Array.isArray(list)) metrics = list
        metricsAt = Date.now()
      })
      .catch(() => {})
      .finally(() => (metricsBusy = false))
  }
  function getAppMetrics() {
    if (Date.now() - metricsAt > 1000) refreshMetrics()
    return metrics.map((m) => ({ ...m, cpu: { ...m.cpu }, memory: { ...m.memory } }))
  }

  // ---- crashReporter: local files only, never uploaded from here ----
  let crashStarted = false
  const crashReporter = {
    start() {
      if (crashStarted) return
      crashStarted = true
      const dumps = app.getPath('crashDumps')
      const reports = path.join(dumps, 'reports')
      try {
        fs.mkdirSync(reports, { recursive: true })
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
        // Node's diagnostic report (JSON) under a crash-file name, so crashReport.ts finds it.
        Object.assign(process.report, { directory: reports, filename: `node-sidecar-${stamp}-${process.pid}.dmp`, reportOnFatalError: true, reportOnUncaughtException: true })
        for (const k of ['excludeEnv', 'excludeNetwork']) {
          try {
            process.report[k] = true
          } catch {}
        }
      } catch (e) {
        console.error(`[sidecar] crash records: ${e.message}`)
      }
      track(ctx.call('app.crashDir', { dir: dumps }))
    },
    getLastCrashReport: () => null,
    getUploadedReports: () => [],
    getUploadToServer: () => false,
    setUploadToServer: () => {},
    addExtraParameter: () => {},
    removeExtraParameter: () => {},
    getParameters: () => ({})
  }

  let quitting = false
  // The last line goes out before Node ends (a line still queued when
  // process.exit runs is lost). Not before `minMs` (quit keeps its 200 ms for
  // async work the quit handlers started); 200 ms more at most if the socket
  // is stuck.
  const tellShellThenExit = (msg, code, minMs = 0) => {
    let sent = false
    let waited = !minMs
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      process.exit(code)
    }
    const maybeEnd = () => sent && waited && end()
    setTimeout(end, minMs + 200)
    if (minMs) setTimeout(() => ((waited = true), maybeEnd()), minMs)
    try {
      bridge.send(msg, () => ((sent = true), maybeEnd()))
    } catch {
      sent = true
      maybeEnd()
    }
  }
  const app = Object.assign(appEvents, {
    whenReady: () => readyPromise,
    isReady: () => ready,
    getPath: (name) => paths.get(name) ?? defaultPath(name),
    setPath: (name, value) => paths.set(name, value),
    // The repo, as for the installed app (`electron .`). EVANI_APP_PATH: trials
    // give it the folder Electron's test copy reports (its main script's), so
    // both see the same files.
    getAppPath: () => process.env.EVANI_APP_PATH || bridge.root,
    getName: () => appName,
    setName: (n) => (appName = n),
    getVersion: () => pkg.version,
    // An installed copy of the shell (config.rs: <exe dir>/resources/app/package.json).
    isPackaged: packaged,
    getLocale: () => 'en-GB',
    getSystemLocale: () => 'en-GB',
    getPreferredSystemLanguages: () => ['en-GB'],
    // The shell holds it from the start (appsys.rs single_instance); Electron's
    // extra data for the first instance isn't passed on.
    requestSingleInstanceLock: () => {
      if (!held) track(ctx.call('app.instance.lock'))
      held = true
      return true
    },
    hasSingleInstanceLock: () => held,
    releaseSingleInstanceLock: () => {
      if (!held) return
      held = false
      track(ctx.call('app.instance.release'))
    },
    setAppUserModelId: () => {},
    setAsDefaultProtocolClient,
    isDefaultProtocolClient,
    removeAsDefaultProtocolClient,
    commandLine: { appendSwitch: () => {}, hasSwitch: () => false, getSwitchValue: () => '', appendArgument: () => {} },
    focus: () => bridge.send({ t: 'window', op: 'focus' }),
    quit: () => {
      if (quitting) return
      quitting = true
      const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
      appEvents.emit('before-quit', e)
      if (e.defaultPrevented) return (quitting = false)
      appEvents.emit('will-quit', e)
      appEvents.emit('quit', e, 0)
      afterPending(() => tellShellThenExit({ t: 'quit' }, 0, 200))
    },
    // No quit events. The shell is told first: a Node held open (an inspector
    // waiting to detach) would otherwise keep the shell running (router.rs).
    exit: (code = 0) => {
      quitting = true
      code = Number.isInteger(code) ? code : 0
      afterPending(() => tellShellThenExit({ t: 'exit', code }, code))
    },
    // As Electron: the same exe and arguments unless given; it starts once this one has quit.
    relaunch: (opts = {}) => {
      let args = Array.isArray(opts?.args) ? opts.args.map(String) : undefined
      // The main script is the sidecar's argument, not the shell's.
      if (args?.length && process.argv[1] && path.resolve(args[0]) === path.resolve(process.argv[1])) args = args.slice(1)
      const execPath = opts?.execPath && opts.execPath !== process.execPath ? String(opts.execPath) : undefined
      track(ctx.call('app.relaunch', { execPath, args }))
    },
    getGPUFeatureStatus: () => ({}),
    getAppMetrics,
    dock: undefined
  })

  // Electron fires 'ready' after the main script's first turn (sidecar-boot.cjs).
  function markReady() {
    if (ready) return
    ready = true
    appEvents.emit('will-finish-launching')
    appEvents.emit('ready', {}, {})
    readyResolve()
    refreshMetrics()
    for (const m of early.splice(0)) secondInstance(m)
  }

  // Before the main script runs (sidecar-boot.cjs): what other modules need
  // first (safeStorage's key), in turn.
  async function prepare() {
    for (const fn of ctx.prepares ?? []) {
      try {
        await fn()
      } catch (e) {
        console.error(`[sidecar] a start-up step failed: ${e?.message ?? e}`)
      }
    }
  }

  const net = { fetch: (...a) => fetch(...a), isOnline: () => true, online: true }
  // For the other modules (window.cjs emits 'window-all-closed' on it).
  ctx.appEvents = appEvents
  return {
    electron: { app: partial('app', app), net: partial('net', net), crashReporter: partial('crashReporter', crashReporter) },
    shell: { markReady, prepare }
  }
}

module.exports = { install }
