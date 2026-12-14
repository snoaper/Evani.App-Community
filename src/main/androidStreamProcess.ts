// The phones' process: an Electron utility process started by
// appStudioAndroid.ts while App Studio shows Android phones. It holds the
// connection to each phone's control endpoint and sends the pictures straight
// to the window over a message port (the main process never handles a
// picture), and the window's touches and keys back to the phones. See
// androidStreamCore.ts for what it does.
//
// From the main process (parentPort):
//   { type: 'phones', phones: { before?: { port, token? }, after?: ... } }
//   { type: 'window' } with a port: the review window's end
//   { type: 'stop' }

import type { MessagePortMain } from 'electron'
import { cleanWindowMessage, type PhoneSide } from '../shared/androidPreview'
import { connectEmulator } from './emulatorGrpc'
import { createPhoneStreams } from './androidStreamCore'

const parent = process.parentPort
let windowPort: MessagePortMain | null = null

const streams = createPhoneStreams({
  connect: (endpoint) => connectEmulator(endpoint),
  post: (message) => windowPort?.postMessage(message),
  now: Date.now,
  later: (fn, ms) => {
    const t = setTimeout(fn, ms)
    return { cancel: () => clearTimeout(t) }
  },
  log: (line) => parent.postMessage({ type: 'log', line })
})

const endpointOf = (v: unknown): { port: number; token?: string } | null => {
  if (!v || typeof v !== 'object') return null
  const e = v as { port?: unknown; token?: unknown }
  const port = Number(e.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null
  return { port, ...(typeof e.token === 'string' && e.token ? { token: e.token } : {}) }
}

parent.on('message', (e) => {
  const m = e.data as { type?: string; phones?: Record<string, unknown> }
  if (m?.type === 'phones') {
    for (const side of ['before', 'after'] as PhoneSide[]) streams.setPhone(side, endpointOf(m.phones?.[side]))
    return
  }
  if (m?.type === 'window') {
    const port = e.ports[0]
    if (!port) return
    if (windowPort) {
      streams.windowGone()
      windowPort.close()
    }
    windowPort = port
    port.on('message', (ev) => {
      const msg = cleanWindowMessage(ev.data)
      if (msg) streams.fromWindow(msg)
    })
    port.on('close', () => {
      if (windowPort === port) {
        windowPort = null
        streams.windowGone()
      }
    })
    port.start()
    return
  }
  if (m?.type === 'stop') {
    streams.stopAll()
    windowPort?.close()
    setTimeout(() => process.exit(0), 50)
  }
})

parent.postMessage({ type: 'ready' })
