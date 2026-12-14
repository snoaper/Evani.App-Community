// Evani Remote straight over the home network (docs/remote.md "Home network"): when the phone is on the same
// Wi-Fi as this PC it reaches the hub directly, without the round trip through Evani's relay. Electron-free.
//
// What it is and isn't:
// - A WebSocket only, at /lan, carrying the hub's own frames (remoteHubCore.ts): the same sealed handshake and
//   session as every other way in, so nothing readable crosses the network and only a phone this PC paired gets
//   past the handshake. No page, no files, no other path: every plain request gets a bare 404.
// - Reconnecting only: the first frame must be a paired phone's 'hello'. Pairing (the QR code) stays on the relay,
//   so the PC always learns the phone's relay id and the phone can fall back to the relay anywhere.
// - Bound to this PC's private home-network addresses only (10/8, 172.16/12, 192.168/16), one listener per
//   address, never 0.0.0.0, never a public address. Nothing is forwarded on the router, so it can't
//   be reached from the internet.
// - A connection is taken only from the same subnet as the address it came in on, with this listener's own
//   address as its Host (no DNS rebinding), and no Origin or only the relay page's own (no other web page).
// - Rate limited per address, and a cap on open connections.

import http from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { MAX_FRAME_CHARS } from '../shared/remoteProtocol'
import type { RemoteLink, RemoteTransport, RemoteTransportInfo } from './remoteHubCore'
import { authority, createRateLimiter, isLoopbackIp, plainAddress } from './remoteNetCore'

export const LAN_PATH = '/lan'
export const MAX_LAN_HOSTS = 4
export const LAN_SOCKETS_PER_MINUTE = 30
export const MAX_LAN_SOCKETS = 16
export const LAN_HELLO_MS = 10_000 // the first frame must come within this long

export interface LanHost {
  address: string
  netmask: string
}

export interface NetIface {
  address: string
  netmask: string
  family: string | number
  internal: boolean
}

const v4 = (a: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a)
  if (!m) return null
  const p = m.slice(1).map(Number)
  return p.every((x) => x <= 255) ? p : null
}
const v4num = (p: number[]): number => ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0

// A private home-network IPv4 address (RFC 1918). Not carrier-grade NAT (100.64/10), not link-local, not loopback.
export function isPrivateV4(address: unknown): boolean {
  const p = typeof address === 'string' ? v4(plainAddress(address)) : null
  if (!p) return false
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168)
}

// The same subnet: the peer and the listener's address agree on every bit of the netmask. A mask wider than
// /16 is narrowed to /16, so a misconfigured adapter can't open the listener to a whole private range.
export function sameSubnet(peer: string, host: LanHost): boolean {
  const a = v4(plainAddress(peer))
  const b = v4(host.address)
  const m = v4(host.netmask)
  if (!a || !b || !m) return false
  let mask = v4num(m)
  if ((mask & 0xffff0000) >>> 0 !== 0xffff0000) mask = 0xffff0000
  return (v4num(a) & mask) >>> 0 === (v4num(b) & mask) >>> 0
}

// This PC's private home-network addresses (os.networkInterfaces()), the usual home ranges first, at most MAX_LAN_HOSTS.
export function lanHosts(ifaces: Record<string, NetIface[] | undefined>): LanHost[] {
  const out: LanHost[] = []
  const seen = new Set<string>()
  for (const list of Object.values(ifaces)) {
    for (const i of list ?? []) {
      if (i.internal || !(i.family === 'IPv4' || i.family === 4) || !isPrivateV4(i.address) || seen.has(i.address)) continue
      seen.add(i.address)
      out.push({ address: i.address, netmask: v4(i.netmask) ? i.netmask : '255.255.255.0' })
    }
  }
  const rank = (a: string) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2)
  return out.sort((x, y) => rank(x.address) - rank(y.address)).slice(0, MAX_LAN_HOSTS)
}

export const lanKey = (hosts: readonly LanHost[]): string => hosts.map((h) => `${h.address}/${h.netmask}`).join(',')

export interface LanUpgrade {
  peer: string // the connection's address (plainAddress)
  local: string // the address it came in on
  host: unknown // Host header
  origin: unknown // Origin header
  url: unknown
}

// May this upgrade through? (pure, for tests)
export function checkLanUpgrade(u: LanUpgrade, hosts: readonly LanHost[], port: number, relayOrigin: string | null, allowLoopback = false): boolean {
  if (u.url !== LAN_PATH) return false
  const bound = hosts.find((h) => h.address === u.local)
  if (!bound) return false
  if (typeof u.host !== 'string' || u.host.toLowerCase() !== authority(bound.address, port)) return false
  if (u.origin !== undefined && !(relayOrigin && typeof u.origin === 'string' && u.origin === relayOrigin)) return false
  if (allowLoopback && isLoopbackIp(u.peer) && isLoopbackIp(bound.address)) return true
  return isPrivateV4(u.peer) && sameSubnet(u.peer, bound)
}

export interface LanOptions {
  hosts: LanHost[]
  port: number // 0: any free port (saved as lanPort, so phones keep the address)
  relayOrigin: string | null // the relay page's origin (https://relay.evani.app), the only web page that may connect
  allowLoopback?: boolean // tests only: 127.0.0.1 as the "home network"
  limits?: { sockets?: number; windowMs?: number; open?: number; helloMs?: number }
  onListening?: (port: number) => void
  log?: (line: string) => void
}

export type LanListener = RemoteTransport & { port(): number | null; hosts(): LanHost[] }

export function createLanListener(opts: LanOptions): LanListener {
  const log = (line: string) => opts.log?.(`[remote lan] ${line}`)
  const sockets = createRateLimiter({ limit: opts.limits?.sockets ?? LAN_SOCKETS_PER_MINUTE, windowMs: opts.limits?.windowMs ?? 60_000 })
  const maxOpen = opts.limits?.open ?? MAX_LAN_SOCKETS
  const helloMs = opts.limits?.helloMs ?? LAN_HELLO_MS
  let servers: http.Server[] = []
  let wss: WebSocketServer | null = null
  let boundPort: number | null = null
  let bound: LanHost[] = []

  return {
    port: () => boundPort,
    hosts: () => bound,

    async start(onLink: (link: RemoteLink) => void): Promise<RemoteTransportInfo> {
      const hosts = opts.hosts.filter((h) => isPrivateV4(h.address) || (opts.allowLoopback && h.address === '127.0.0.1'))
      if (!hosts.length) throw new Error('No home-network address to listen on.')
      const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_CHARS, perMessageDeflate: false })
      let port = opts.port

      const upgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        const peer = plainAddress(req.socket.remoteAddress)
        const local = plainAddress(req.socket.localAddress)
        const ok =
          boundPort !== null &&
          checkLanUpgrade({ peer, local, host: req.headers.host, origin: req.headers.origin, url: req.url }, bound, boundPort, opts.relayOrigin, opts.allowLoopback) &&
          ws.clients.size < maxOpen &&
          sockets.allow(peer)
        if (!ok) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        ws.handleUpgrade(req, socket, head, (sock) => onLink(lanLink(sock, helloMs)))
      }

      const make = (): http.Server => {
        const srv = http.createServer((_req, res) => {
          res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
          res.end('Not found.')
        })
        srv.on('upgrade', upgrade)
        srv.on('clientError', (_e, socket) => socket.destroy())
        srv.maxConnections = 32
        srv.headersTimeout = 10_000
        srv.requestTimeout = 15_000
        return srv
      }

      const listen = (srv: http.Server, host: string, p: number) =>
        new Promise<number>((resolve, reject) => {
          const onError = (e: Error) => reject(e)
          srv.once('error', onError)
          srv.listen({ port: p, host, exclusive: true }, () => {
            srv.off('error', onError)
            srv.on('error', (e) => log(`server error: ${e.message}`))
            resolve((srv.address() as { port: number }).port)
          })
        })

      const started: http.Server[] = []
      const ok: LanHost[] = []
      try {
        for (const h of hosts) {
          const srv = make()
          try {
            port = await listen(srv, h.address, port)
            started.push(srv)
            ok.push(h)
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code
            // An address that went away between the look and the bind is skipped; the first must work.
            if (started.length && code === 'EADDRNOTAVAIL') {
              log(`skipped ${h.address}: ${code}`)
              continue
            }
            throw e
          }
        }
      } catch (e) {
        await Promise.all(started.map((s) => new Promise<void>((r) => s.close(() => r()))))
        ws.close()
        throw e
      }
      servers = started
      wss = ws
      boundPort = port
      bound = ok
      opts.onListening?.(port)
      log(`listening on ${ok.map((h) => authority(h.address, port)).join(', ')}`)
      return { url: `ws://${authority(ok[0].address, port)}${LAN_PATH}` }
    },

    stop(): Promise<void> {
      const list = servers
      const ws = wss
      servers = []
      wss = null
      boundPort = null
      bound = []
      for (const c of ws?.clients ?? []) c.terminate()
      ws?.close()
      return Promise.all(
        list.map(
          (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve())
              srv.closeAllConnections?.()
            })
        )
      ).then(() => undefined)
    }
  }
}

// One phone's connection as the hub sees it. The first frame must be a paired phone's hello, within helloMs;
// anything else (a pairing attempt, binary, silence) closes it before the hub is bothered.
function lanLink(sock: WebSocket, helloMs: number): RemoteLink {
  let first = true
  const t = setTimeout(() => {
    if (first) sock.terminate()
  }, helloMs)
  t.unref?.()
  sock.on('close', () => clearTimeout(t))
  return {
    send: (text) => {
      if (sock.readyState === sock.OPEN) sock.send(text)
    },
    close: () => sock.close(),
    onFrame: (cb) =>
      sock.on('message', (data, isBinary) => {
        if (isBinary) return sock.close()
        const text = data.toString()
        if (first) {
          if (!text.startsWith('{"t":"hello"')) return sock.close()
          first = false
          clearTimeout(t)
        }
        cb(text)
      }),
    onClose: (cb) => sock.on('close', cb)
  }
}
