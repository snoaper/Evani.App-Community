// Stage 1's transport: Evani.App copies on the same PC, over 127.0.0.1 only (design §10; the
// internet transport is iroh in stage 2). Each copy listens on a free local port; a rendezvous folder
// that every copy on this PC can read is the address book:
//   invites/<invite id>.json   what an invite code points at, sealed with a key from the code (the code
//                              itself is never written; the folder can't tell whose workspace it is)
//   peers/<key id>.json        where a key can be reached now
// Nothing here leaves the PC: the server binds 127.0.0.1 and refuses any other address. Frames are
// sealed end to end by session.ts, so this layer only carries text.
// tests/collabE2E.test.mjs, tests/collabCore.test.mjs.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { openBox, sealBox } from '../core/invite'
import { keyId } from '../core/identity'
import { guarded } from './guarded'
import { isPeerAddress, MAX_FRAME_BYTES, type CollabConnection, type CollabTransport, type InviteOffer, type PeerAddress, type TransportStatus } from './transport'

export const defaultRendezvousDir = (): string => path.join(os.tmpdir(), 'evani-collab-loopback')

const ID_RE = /^[0-9a-f]{16,64}$/

function wrap(ws: WebSocket): CollabConnection {
  const queue: string[] = []
  let onMsg: ((t: string) => void) | null = null
  const closers: (() => void)[] = []
  let closed = false
  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    const text = data.toString()
    if (onMsg) guarded('link message', () => onMsg!(text))
    else queue.push(text)
  })
  const closeOnce = () => {
    if (closed) return
    closed = true
    for (const c of closers.splice(0)) guarded('link ended', c)
  }
  ws.on('close', closeOnce)
  ws.on('error', () => {
    closeOnce()
    try {
      ws.terminate()
    } catch {
      /* gone */
    }
  })
  return {
    send(text) {
      if (ws.readyState === WebSocket.OPEN) ws.send(text)
    },
    onMessage(cb) {
      onMsg = cb
      while (queue.length) cb(queue.shift()!)
    },
    onClose(cb) {
      if (closed) guarded('link ended', cb)
      else closers.push(cb)
    },
    path: () => 'local',
    close() {
      try {
        ws.close()
      } catch {
        /* gone */
      }
      setTimeout(() => {
        try {
          ws.terminate()
        } catch {
          /* gone */
        }
      }, 500).unref()
    }
  }
}

const isLoopback = (addr: string | undefined) => !!addr && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')

export function createLoopbackTransport(o: { dir?: string } = {}): CollabTransport {
  const dir = o.dir ?? defaultRendezvousDir()
  let server: WebSocketServer | null = null
  const sockets = new Set<WebSocket>()
  const file = (kind: 'invites' | 'peers', id: string) => {
    if (!ID_RE.test(id)) throw new Error('bad id')
    return path.join(dir, kind, `${id}.json`)
  }
  const put = (f: string, value: unknown) => {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const tmp = `${f}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value))
    fs.renameSync(tmp, f)
  }
  const get = (f: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'))
    } catch {
      return null
    }
  }
  let state: TransportStatus['state'] = 'starting'
  return {
    kind: 'loopback',
    status: () => ({ kind: 'loopback', state, relay: 'off' }),
    async start(onIncoming) {
      if (server) throw new Error('already started')
      const s = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false })
      server = s
      s.on('connection', (ws, req) => {
        if (!isLoopback(req.socket.remoteAddress)) {
          ws.terminate()
          return
        }
        sockets.add(ws)
        ws.on('close', () => sockets.delete(ws))
        guarded('incoming link', () => onIncoming(wrap(ws)))
      })
      await new Promise<void>((resolve, reject) => {
        s.once('listening', resolve)
        s.once('error', reject)
      })
      const port = (s.address() as { port: number }).port
      state = 'ready'
      return { transport: 'loopback', port }
    },
    dial(address) {
      if (!isPeerAddress(address) || address.transport !== 'loopback') return Promise.reject(new Error('That address is not on this PC.'))
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${address.port}`, { maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, handshakeTimeout: 5000 })
        const fail = () => reject(new Error('The other Evani.App could not be reached.'))
        ws.once('error', fail)
        ws.once('open', () => {
          ws.off('error', fail)
          sockets.add(ws)
          ws.on('close', () => sockets.delete(ws))
          resolve(wrap(ws))
        })
      })
    },
    async publishInvite(inviteId, offer, boxKey) {
      put(file('invites', inviteId), { v: 1, box: sealBox(offer, boxKey), exp: offer.expiresAt })
    },
    async findInvite(inviteId, boxKey) {
      if (!ID_RE.test(inviteId)) return null
      const f = file('invites', inviteId)
      const rec = get(f) as { v?: number; box?: string; exp?: number } | null
      if (!rec || rec.v !== 1 || typeof rec.exp !== 'number') return null
      if (rec.exp < Date.now()) {
        fs.rmSync(f, { force: true })
        return null
      }
      const v = openBox(rec.box, boxKey) as InviteOffer | null
      if (!v || v.v !== 1 || typeof v.host !== 'string' || !isPeerAddress(v.address) || typeof v.expiresAt !== 'number' || v.expiresAt < Date.now()) return null
      return v
    },
    async withdrawInvite(inviteId) {
      if (ID_RE.test(inviteId)) fs.rmSync(file('invites', inviteId), { force: true })
    },
    async announce(address, signer) {
      put(file('peers', keyId(signer.key)), { address, at: Date.now(), pid: process.pid })
    },
    async locate(key) {
      const v = get(file('peers', keyId(key))) as { address?: unknown } | null
      return v && isPeerAddress(v.address) ? v.address : null
    },
    async stop() {
      state = 'stopped'
      for (const ws of sockets) {
        try {
          ws.terminate()
        } catch {
          /* gone */
        }
      }
      sockets.clear()
      const s = server
      server = null
      if (s) await new Promise<void>((r) => s.close(() => r()))
    }
  }
}
