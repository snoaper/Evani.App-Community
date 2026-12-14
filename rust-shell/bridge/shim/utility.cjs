// utilityProcess and MessageChannelMain (owner: the data/app worker,
// DECISIONS.md S8).
//
// A utility process is a plain Node child (the sidecar's own Node) started
// with utility-child.cjs, which gives it Electron's process.parentPort
// ('message' events as { data, ports }, postMessage). Messages go over the
// child's IPC channel ('advanced' serialization keeps bytes).
//
// MessageChannelMain makes two connected ends. An end stays here (the main
// code uses it), or is handed to a utility process (postMessage's transfer
// list) or to the page (webContents.postMessage, window.cjs ->
// ctx.portsToPage). Whatever is posted on an end reaches its peer, wherever
// that is: here as a 'message' event, in a child over its IPC channel, in the
// page as the reserved event PORT_CHANNEL (renderer-bridge.js turns it into a
// real MessagePort). The page's messages come back as "app.port" notes
// (appsys.rs bridge_port). Closing either end closes the other.

'use strict'
const { EventEmitter } = require('node:events')
const path = require('node:path')

const PORT_CHANNEL = '__evani:port'
const CHILD_SHIM = path.join(__dirname, 'utility-child.cjs')
// A utility process refuses an outside debugger whenever the engine does (REPO-27; src/main/noOutsideDebuggerCore.ts):
// fork's own execArgv replaces the engine's, so --disable-sigusr1 is passed on here.
const NO_OUTSIDE_DEBUGGER = '--disable-sigusr1'
const noOutsideDebugger = (parent = process.execArgv) => (parent.includes(NO_OUTSIDE_DEBUGGER) ? [NO_OUTSIDE_DEBUGGER] : [])

function install(ctx) {
  let nextId = 0
  const ports = new Map() // id -> MessagePortMain (ends here and ends handed out)
  const children = new Set()

  class MessagePortMain extends EventEmitter {
    constructor() {
      super()
      this._id = `p${process.pid}-${++nextId}`
      this._peer = null
      this._where = 'local' // 'local' | 'page' | 'child'
      this._child = null
      this._started = false
      this._queue = []
      this._closed = false
      ports.set(this._id, this)
    }
    postMessage(message, transfer) {
      if (this._closed) return
      if (transfer?.length) throw new Error('Sending a port through a port is not available in the Rust shell.')
      deliver(this._peer, message)
    }
    start() {
      this._started = true
      for (const data of this._queue.splice(0)) this.emit('message', { data, ports: [] })
    }
    close() {
      closeEnd(this)
    }
  }

  class MessageChannelMain {
    constructor() {
      this.port1 = new MessagePortMain()
      this.port2 = new MessagePortMain()
      this.port1._peer = this.port2
      this.port2._peer = this.port1
    }
  }

  function deliver(port, data) {
    if (!port || port._closed) return
    if (port._where === 'local' || port._where === 'pending') {
      if (port._started && port._where === 'local') port.emit('message', { data, ports: [] })
      else port._queue.push(data)
    } else if (port._where === 'page') ctx.bridge.send({ t: 'event', channel: PORT_CHANNEL, args: [{ id: port._id, data }] })
    else if (port._where === 'child' && port._child.connected) port._child.send({ __evaniPort: port._id, data })
  }

  function closeEnd(port) {
    if (!port || port._closed) return
    port._closed = true
    ports.delete(port._id)
    if (port._where === 'page') ctx.bridge.send({ t: 'event', channel: PORT_CHANNEL, args: [{ id: port._id, close: true }] })
    else if (port._where === 'child' && port._child.connected) port._child.send({ __evaniPort: port._id, close: true })
    port.emit('close')
    closeEnd(port._peer)
  }

  // Hands ends over: they're no longer usable here. Messages queued for them go along.
  function transfer(list, where, child) {
    const ends = [...(list ?? [])]
    for (const p of ends) {
      if (!(p instanceof MessagePortMain) || p._closed || p._where !== 'local') throw new Error('An object could not be cloned.')
    }
    for (const p of ends) p._where = 'pending'
    return {
      ids: ends.map((p) => p._id),
      done() {
        for (const p of ends) {
          p._where = where
          p._child = child ?? null
          for (const data of p._queue.splice(0)) deliver(p, data)
        }
      }
    }
  }

  // webContents.postMessage (window.cjs): the page's ends, as ids.
  ctx.portsToPage = (list) => {
    const t = transfer(list, 'page')
    setImmediate(t.done)
    return t.ids
  }

  // From the page (appsys.rs bridge_port).
  ctx.on('app.port', (m) => {
    const p = ports.get(String(m?.id))
    if (!p || p._where !== 'page') return
    if (m.close) closeEnd(p)
    else deliver(p._peer, m.data)
  })

  class UtilityProcess extends EventEmitter {
    constructor(modulePath, args = [], opts = {}) {
      super()
      const { fork } = require('node:child_process')
      const env = { ...(opts.env ?? process.env) }
      // The link to the shell is the sidecar's alone.
      delete env.EVANI_BRIDGE_TOKEN
      delete env.EVANI_BRIDGE_PORT
      const stdio = opts.stdio === 'pipe' || opts.stdio === 'ignore' || opts.stdio === 'inherit' ? opts.stdio : Array.isArray(opts.stdio) ? [...opts.stdio.slice(0, 3), 'ipc'] : 'inherit'
      const child = fork(modulePath, args, { cwd: opts.cwd, env, stdio, execArgv: [...noOutsideDebugger(), '--require', CHILD_SHIM, ...(opts.execArgv ?? [])], serialization: 'advanced', windowsHide: true })
      this._child = child
      this.serviceName = opts.serviceName ?? 'Node Utility Process'
      this.stdout = child.stdout ?? null
      this.stderr = child.stderr ?? null
      children.add(this)
      child.on('spawn', () => this.emit('spawn'))
      child.on('error', (e) => this.emit('error', 'FatalError', e?.message ?? String(e)))
      child.on('message', (m) => {
        if (m && typeof m === 'object' && typeof m.__evaniPort === 'string') {
          const p = ports.get(m.__evaniPort)
          if (!p || p._where !== 'child' || p._child !== child) return
          if (m.close) closeEnd(p)
          else deliver(p._peer, m.data)
          return
        }
        if (m && typeof m === 'object' && m.__evaniMsg) this.emit('message', m.data)
      })
      child.on('exit', (code) => {
        children.delete(this)
        for (const p of [...ports.values()]) if (p._where === 'child' && p._child === child) closeEnd(p)
        this.emit('exit', code ?? 0)
      })
    }
    get pid() {
      return this._child.exitCode === null && this._child.signalCode === null ? this._child.pid : undefined
    }
    postMessage(message, transfer) {
      if (!this._child.connected) return
      const t = transfer?.length ? transferTo(transfer, this._child) : null
      this._child.send({ __evaniMsg: true, data: message, ports: t ? t.ids : [] })
      t?.done()
    }
    kill() {
      return this._child.kill()
    }
  }
  const transferTo = (list, child) => transfer(list, 'child', child)

  // For app.getAppMetrics (app.cjs).
  ctx.utilityPids = () => [...children].filter((c) => c.pid).map((c) => ({ pid: c.pid, name: c.serviceName }))

  const utilityProcess = {
    fork: (modulePath, args = [], opts = {}) => new UtilityProcess(modulePath, args, opts)
  }
  return {
    electron: { utilityProcess: ctx.partial('utilityProcess', utilityProcess), MessageChannelMain },
    shell: {}
  }
}

module.exports = { install, PORT_CHANNEL, noOutsideDebugger }
