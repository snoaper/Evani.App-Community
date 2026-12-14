// Inside a utility process (utility.cjs starts it with --require this file):
// Electron's process.parentPort over the child's IPC channel.
//   parentPort.on('message', (e) => e.data, e.ports)   from utilityProcess.postMessage
//   parentPort.postMessage(m)                          -> the parent's 'message' event
// Ports handed over with a message work as MessagePortMain: postMessage,
// start (messages wait until then), close, 'message' and 'close' events.

'use strict'
const { EventEmitter } = require('node:events')

process.type = 'utility'
const held = new Map() // id -> ChildPort
const send = (m) => {
  if (process.connected) process.send(m)
}

class ChildPort extends EventEmitter {
  constructor(id) {
    super()
    this._id = id
    this._started = false
    this._queue = []
    this._closed = false
    held.set(id, this)
  }
  postMessage(data) {
    if (!this._closed) send({ __evaniPort: this._id, data })
  }
  start() {
    this._started = true
    for (const data of this._queue.splice(0)) this.emit('message', { data, ports: [] })
  }
  close() {
    if (this._closed) return
    send({ __evaniPort: this._id, close: true })
    this._gone()
  }
  _gone() {
    this._closed = true
    held.delete(this._id)
    this.emit('close')
  }
  _deliver(data) {
    if (this._started) this.emit('message', { data, ports: [] })
    else this._queue.push(data)
  }
}

const parentPort = new EventEmitter()
parentPort.postMessage = (data) => send({ __evaniMsg: true, data })
parentPort.start = () => {}
parentPort.close = () => {}

process.on('message', (m) => {
  if (!m || typeof m !== 'object') return
  if (typeof m.__evaniPort === 'string') {
    const p = held.get(m.__evaniPort)
    if (!p) return
    if (m.close) p._gone()
    else p._deliver(m.data)
    return
  }
  if (m.__evaniMsg) parentPort.emit('message', { data: m.data, ports: (m.ports ?? []).map((id) => new ChildPort(id)) })
})

Object.defineProperty(process, 'parentPort', { value: parentPort, enumerable: false, configurable: false, writable: false })
