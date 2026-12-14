// Evani.Live's Evani.Link receiver, from the main side, without Electron (src/main/liveLink.ts runs
// it; tests/liveLink.test.mjs runs it in plain Node against a stand-in agent):
//
//   - where this PC's Evani.Link agent is: its settings folder's api-endpoint.json (the named pipe or
//     socket) and api-token, as Evani.Link's own docs say (link/docs/API.md section 1);
//   - its local API: the screens shared to this PC (GET /v1/screen/sources, the screen_sources event)
//     and one picked screen's picture stream (GET /v1/screen/sources/{id}/stream: length-prefixed
//     records, H.264 Annex-B or JPEG pictures; section 6);
//   - the host: the list, and one watch per picked source shared by the stream's capture and the
//     Layout preview, with connecting / connected / lost (4 s without a picture, or the stream ended) /
//     reconnected, trying again by itself;
//   - Evani.Link 0.4.0 and later: its once-a-second summary (delay, pictures a second, dropped) for
//     the readout; a drop it mends by itself (`stalled`, then `resumed`) keeps the stream open; and a
//     key picture is asked for when a reader needs one (it sends them only on request, not every 2 s);
//   - the pictures go down a named pipe (one per watch start) straight into ffmpeg, which fits them
//     into the stream's relay exactly as a shared screen is fitted (liveStreamCore.ts layerGraph).
//
// Evani.Link carries pictures only (no sound): its SPEC section 15.1.

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { layerGraph, previewJpeg, type CaptureLayer } from './liveStreamCore'
import { EMPTY_LINK_VIEW, linkDeviceOf, linkNameOf, linkSourceId, type LinkAgentState, type LinkHealthView, type LinkLinkState, type LinkLinkView, type LinkSourceView, type LinkView } from '../shared/liveLink'
import type { LinkSpeed } from '../shared/linkDevice'
import { agentExeFor, macCheck, type MacCheckAnswer } from '../../scripts/linkPipe.mjs'
import type { LaneStats, LinkLane } from './linkLaneCore'

// ---- Where the agent is ----

export function linkConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  if (env.EVANI_LINK_CONFIG_DIR) return env.EVANI_LINK_CONFIG_DIR
  return platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Evani.Link') : path.join(home, 'Library', 'Application Support', 'Evani.Link')
}

export interface LinkEndpoint {
  address: string
  token: string
  pid: number
}

// The agent's address and token, only from its own settings folder (never sent anywhere else: API.md 1.3).
export function readLinkEndpoint(dir: string, read: (f: string) => string): LinkEndpoint | null {
  let info: any
  let token = ''
  try {
    info = JSON.parse(read(path.join(dir, 'api-endpoint.json')))
    token = read(path.join(dir, 'api-token')).trim()
  } catch {
    return null
  }
  const address = typeof info?.address === 'string' ? info.address : ''
  // A Mac: exactly <settings folder>/run/api.sock (Evani.Link's API.md 1.2, as scripts/release/linkMacCore.mjs
  // macEndpoint reads it), never a look-alike folder beside it or a path through '..' (security review S1).
  const okAddress = /^\\\\\.\\pipe\\evani-link-[0-9a-f]{16}$/i.test(address) || (path.posix.isAbsolute(dir) && !dir.split('/').includes('..') && address === path.posix.join(dir, 'run', 'api.sock'))
  if (!okAddress || !/^[0-9a-f]{64}$/i.test(token)) return null
  return { address, token, pid: Number(info.pid) || 0 }
}

// ---- The local API ----

export interface LinkApiError {
  status: number // 0: no answer (not running)
  code: string
  message: string
  retryAfterMs?: number // Evani.Link 0.5.3's hint with `link_not_ready`: ask again after about this long
}

export interface LinkApi {
  get(route: string): Promise<any>
  post(route: string): Promise<any> // no body
  delete(route: string): Promise<any> // no body (DELETE /v1/input/view closes the full-screen view)
  events(onEvent: (e: any) => void, onClose: () => void): { close(): void }
  stream(route: string, onData: (chunk: Buffer) => void, onEnd: (err: LinkApiError | null) => void): { close(): void }
}

const apiError = (status: number, body: string, fallback: string): LinkApiError => {
  try {
    const j = JSON.parse(body)
    const after = Number(j?.error?.retry_after_ms)
    return { status, code: String(j?.error?.code ?? ''), message: String(j?.error?.message ?? fallback).slice(0, 400), ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: after } : {}) }
  } catch {
    return { status, code: '', message: fallback }
  }
}

// A Mac: the socket check (scripts/linkPipe.mjs macCheck: the socket's private folder and owner, then the process the
// endpoint names is this user's evani-link-agent and has the socket open) runs before every request, event list and
// picture stream here, so the token is never written to a socket that failed it (security review S1). The process
// check is kept a few seconds per process, as for the checked client; the folder check runs every time. Windows: the
// pipe as before (its name is Evani.Link's own; the routes that change sharing use the checked client).
export interface LinkApiOptions {
  platform?: NodeJS.Platform
  macDeps?: unknown // a test's stand-ins for macCheck
}
const macSeen = new Map<string, number>()
const MAC_AGENT = agentExeFor('darwin')

function macRefusal(r: MacCheckAnswer): LinkApiError | null {
  if (r.kind === 'ok') return null
  if (r.kind === 'refused') return { status: 0, code: 'not_our_agent', message: 'The program on Evani.Link’s socket didn’t pass Evani.App’s check, so nothing was sent to it.' }
  if (r.kind === 'agent-changed') return { status: 0, code: 'agent_changed', message: 'Evani.Link isn’t answering on this PC.' }
  return { status: 0, code: r.kind === 'no-pipe' ? 'ENOENT' : 'error', message: 'Evani.Link isn’t answering on this PC.' }
}

export function makeLinkApi(ep: LinkEndpoint, timeoutMs = 8000, o: LinkApiOptions = {}): LinkApi {
  const headers = { Host: 'evani-link', Authorization: `Bearer ${ep.token}` }
  const mac = (o.platform ?? process.platform) === 'darwin'
  // null: checked (or not a Mac); otherwise why nothing may be sent.
  const gate = async (): Promise<LinkApiError | null> => {
    if (!mac) return null
    try {
      return macRefusal(await macCheck(ep.address, MAC_AGENT, ep.pid, { deps: o.macDeps, timeoutMs, seen: macSeen }))
    } catch {
      return { status: 0, code: 'error', message: 'Evani.Link isn’t answering on this PC.' }
    }
  }
  const call = (method: 'GET' | 'POST' | 'DELETE', route: string): Promise<any> =>
      gate().then((refused) => new Promise((resolve, reject) => {
        if (refused) return reject(refused)
        const req = http.request({ socketPath: ep.address, path: route, method, headers: method !== 'GET' ? { ...headers, 'Content-Length': 0 } : headers, timeout: timeoutMs }, (res) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (c) => (text = (text + c).slice(0, 1 << 20)))
          res.on('end', () => {
            if ((res.statusCode ?? 0) < 300) {
              try {
                resolve(text ? JSON.parse(text) : null)
              } catch {
                reject(apiError(res.statusCode ?? 0, '', 'Evani.Link sent an answer that couldn’t be read.'))
              }
            } else reject(apiError(res.statusCode ?? 0, text, `Evani.Link answered ${res.statusCode}.`))
          })
        })
        req.on('timeout', () => req.destroy(new Error('timeout')))
        req.on('error', (e) => reject({ status: 0, code: (e as NodeJS.ErrnoException).code ?? 'error', message: 'Evani.Link isn’t answering on this PC.' } satisfies LinkApiError))
        req.end()
      }))
  return {
    get: (route) => call('GET', route),
    post: (route) => call('POST', route),
    delete: (route) => call('DELETE', route),
    events: (onEvent, onClose) => {
      let closed = false
      let req: http.ClientRequest | null = null
      const done = () => {
        if (closed) return
        closed = true
        onClose()
      }
      const open = () => {
      req = http.request({ socketPath: ep.address, path: '/v1/events', method: 'GET', headers }, (res) => {
        if ((res.statusCode ?? 0) >= 300) {
          res.resume()
          return done()
        }
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          buf += c
          if (buf.length > 4 << 20) buf = ''
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim()
            buf = buf.slice(i + 1)
            if (!line) continue
            try {
              onEvent(JSON.parse(line))
            } catch {
              // not a line we know
            }
          }
        })
        res.on('end', done)
        res.on('close', done)
      })
      req.on('error', done)
      req.end()
      }
      // Windows: opened straight away, as before; a Mac: only once the socket check passed (and not closed meanwhile).
      if (!mac) open()
      else void gate().then((refused) => (closed ? undefined : refused ? done() : open()))
      return {
        close: () => {
          closed = true
          req?.destroy()
        }
      }
    },
    stream: (route, onData, onEnd) => {
      let ended = false
      let req: http.ClientRequest | null = null
      const end = (err: LinkApiError | null) => {
        if (ended) return
        ended = true
        onEnd(err)
      }
      const open = () => {
      req = http.request({ socketPath: ep.address, path: route, method: 'GET', headers }, (res) => {
        if ((res.statusCode ?? 0) >= 300) {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (c) => (text = (text + c).slice(0, 8192)))
          res.on('end', () => end(apiError(res.statusCode ?? 0, text, `Evani.Link answered ${res.statusCode}.`)))
          return
        }
        res.on('data', (c: Buffer) => !ended && onData(c))
        res.on('end', () => end(null))
        res.on('close', () => end(null))
      })
      req.on('error', () => end({ status: 0, code: 'error', message: 'Evani.Link isn’t answering on this PC.' }))
      req.end()
      }
      if (!mac) open()
      else void gate().then((refused) => (ended ? undefined : refused ? end(refused) : open()))
      return {
        close: () => {
          ended = true
          req?.destroy()
        }
      }
    }
  }
}

// ---- The picture stream's records (API.md section 6) ----

export type LinkRecord =
  | { type: 'json'; msg: any }
  | { type: 'picture'; key: boolean; width: number; height: number; seq: number; ptsUs: number; capturedMs: number; data: Buffer }

export const MAX_RECORD = 64 << 20

// Splits the stream into records by their 4-byte big-endian length. Throws on a record too big to be real.
export class LinkRecordReader {
  private buf: Buffer = Buffer.alloc(0)
  push(chunk: Buffer): LinkRecord[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: LinkRecord[] = []
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0)
      if (len < 1 || len > MAX_RECORD) throw new Error('Evani.Link sent a picture record that couldn’t be read.')
      if (this.buf.length < 4 + len) break
      const body = this.buf.subarray(4, 4 + len)
      this.buf = this.buf.subarray(4 + len)
      if (body[0] === 1) {
        try {
          out.push({ type: 'json', msg: JSON.parse(body.subarray(1).toString('utf8')) })
        } catch {
          // skip what can't be read
        }
      } else if (body[0] === 2 && body.length >= 30) {
        out.push({
          type: 'picture',
          key: (body[1] & 1) === 1,
          width: body.readUInt16BE(2),
          height: body.readUInt16BE(4),
          seq: Number(body.readBigUInt64BE(6)),
          ptsUs: Number(body.readBigUInt64BE(14)),
          capturedMs: Number(body.readBigUInt64BE(22)),
          data: Buffer.from(body.subarray(30))
        })
      }
      // other record types: skipped (new ones may appear)
    }
    return out
  }
}

// ---- ffmpeg: the pictures into the stream's relay, and the preview ----

export type LinkCodec = 'h264' | 'jpeg'
export interface LinkInput {
  pipe: string
  codec: LinkCodec
}

export const linkPipeName = (): string => `evani-live-lnk-${process.pid}-${randomBytes(6).toString('hex')}`
const PIPE_PATH = /^\\\\\.\\pipe\\evani-live-lnk-[a-z0-9-]{4,80}$/
const SOCK_PATH = /^unix:\/.{1,300}\.sock$/
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)

function encodedIn(i: LinkInput, timed = false): string[] {
  if (!(PIPE_PATH.test(i.pipe) || SOCK_PATH.test(i.pipe)) || (i.codec !== 'h264' && i.codec !== 'jpeg')) throw new Error('That isn’t a picture pipe from Evani.Link.')
  // low delay: no probing, no frame threads (each frame threads adds a picture of delay), shown as it comes;
  // timed: each picture timed as it arrives (a raw H.264 or JPEG pipe carries no times; the preview's rate filter needs them);
  // H.264 on Windows is decoded on the graphics card (D3D11VA; ffmpeg falls back to the processor by itself)
  const gpu = i.codec === 'h264' && PIPE_PATH.test(i.pipe) ? ['-hwaccel', 'd3d11va'] : []
  return [...(timed ? ['-use_wallclock_as_timestamps', '1'] : []), '-thread_queue_size', '64', '-probesize', '32768', '-analyzeduration', '0', '-fflags', 'nobuffer', '-flags', 'low_delay', '-threads', '1', ...gpu, '-f', i.codec === 'h264' ? 'h264' : 'mjpeg', '-i', i.pipe]
}

// The source fitted inside w x h, its shape kept, black bars around (as a screen: gfxcapture's scale_aspect).
const fit = (w: number, h: number): string => `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=bicubic,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`

export function linkCaptureArgs(o: { input: LinkInput; width: number; height: number; output: string; layer?: CaptureLayer | null }): string[] {
  const layer = o.layer ?? null
  const w = even(layer ? (layer.tilt ? layer.tilt.content.w : layer.rect.w) : o.width)
  const h = even(layer ? (layer.tilt ? layer.tilt.content.h : layer.rect.h) : o.height)
  const src = fit(w, h)
  const graph = layer ? `${src}[c];${layerGraph({ layer, width: o.width, height: o.height })}` : `${src},format=nv12[v]`
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', ...encodedIn(o.input), '-filter_threads', layer?.tilt ? '2' : '1', '-filter_complex', graph, '-map', '[v]', '-fps_mode', 'passthrough', '-flush_packets', '1', '-f', 'rawvideo', '-pix_fmt', layer?.stacked ? 'rgba' : 'nv12', '-y', o.output]
}

// The Layout panel's moving picture: small JPEGs on stdout (liveStageFeedCore.ts), at most `fps`.
export function linkFeedArgs(o: { input: LinkInput; width: number; height: number; fps: number }): string[] {
  const fps = Math.max(1, Math.min(30, Math.round(o.fps)))
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', ...encodedIn(o.input, true), '-filter_complex', `${fit(even(o.width), even(o.height))},fps=${fps},format=yuvj420p[v]`, '-map', '[v]', '-fps_mode', 'passthrough', ...previewJpeg(even(o.width)), '-flush_packets', '1', '-f', 'mpjpeg', 'pipe:1']
}

// ---- A pipe ffmpeg reads the pictures from ----

// A named pipe (a Unix socket elsewhere) this process serves: every reader starts at a key picture and
// gets each picture after it. A reader that falls behind skips to the next key picture rather than
// building up a delay. A new H.264 reader is led in with copies of its key picture (KEY_LEAD_BYTES).
//
// needKey (Evani.Link 0.4.0 and later, which sends a key picture only when asked): called when a
// reader has to wait for one: it joined with no key picture kept, or with too many pictures since the
// last one to catch up on, or it fell behind. Asked again each second while it still waits. Without
// needKey (an older Evani.Link, a key picture every 2 seconds) a late reader starts from the last one.
export interface PictureFeed {
  input: LinkInput
  write(p: { key: boolean; data: Buffer }): void
  readers(): number
  close(): void
}

const BEHIND = 8 << 20
// a late reader catches up on at most this much since the last key picture (about a second of pictures)
export const CATCH_UP_PICTURES = 60
export const CATCH_UP_BYTES = 4 << 20
export const shortCatchUp = (pictures: number, bytes: number): boolean => pictures > 0 && pictures <= CATCH_UP_PICTURES && bytes <= CATCH_UP_BYTES
// A new H.264 reader's key picture is written again and again until this much went in, and then once
// more with what follows. ffmpeg, told not to buffer (encodedIn: nobuffer), throws away what it reads
// while it works out what the stream is (up to its probe size, 32 KB), the first key picture with it.
// An older Evani.Link sent another one within 2 seconds, so the picture only appeared late; 0.4.0
// sends none by itself, so nothing would ever show. Copies of the same key picture decode fine:
// ffmpeg eats the first ones and starts on a whole one at once (measured with Evani.Live's own ffmpeg:
// 0 pictures out without this, every picture out with it). Twice the probe size, to be sure.
export const KEY_LEAD_BYTES = 64 << 10
export function keyLead(key: Buffer, bytes = KEY_LEAD_BYTES): Buffer {
  if (!key.length || bytes <= 0) return Buffer.alloc(0)
  return Buffer.concat(new Array<Buffer>(Math.ceil(bytes / key.length)).fill(key))
}

// After each H.264 picture: an access unit delimiter, the mark that says "this picture has ended".
// ffmpeg's H.264 reader otherwise knows a picture is whole only when the next one starts, so every
// picture waited for the one after it: one picture's time (17 ms at 60 a second). Measured with
// Evani.Live's own ffmpeg, two pairs of runs (a slowed test sender, about 30 pictures a second):
// written-to-decoded 71 and 89 ms without the mark, 36 and 56 ms with it.
export const PICTURE_END_MARK = Buffer.from([0, 0, 0, 1, 9, 0xf0])

export function openPictureFeed(codec: LinkCodec, platform: NodeJS.Platform = process.platform, dir = os.tmpdir(), o: { needKey?: () => void; reaskMs?: number; leadBytes?: number; endMark?: boolean } = {}): Promise<PictureFeed> {
  const name = linkPipeName()
  const listenAt = platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(dir, `${name}.sock`)
  const input: LinkInput = { pipe: platform === 'win32' ? listenAt : `unix:${listenAt}`, codec }
  // fresh: nothing was written to it yet (its ffmpeg is still working out what the stream is)
  const readers = new Map<net.Socket, { waitKey: boolean; fresh: boolean }>()
  const needKey = codec === 'h264' ? o.needKey : undefined
  // (every JPEG stands alone: the next one shows, nothing to lead with)
  const leadBytes = codec === 'h264' ? (o.leadBytes ?? KEY_LEAD_BYTES) : 0
  const lead = (sock: net.Socket, key: Buffer) => {
    const copies = keyLead(key, leadBytes)
    if (copies.length) sock.write(copies)
  }
  const whole = codec === 'h264' && o.endMark !== false ? (b: Buffer) => Buffer.concat([b, PICTURE_END_MARK]) : (b: Buffer) => b
  // the pictures since the last key picture (each with its end mark): a reader that connects late
  // starts at once from there; gopKey: that key picture as it came, for the lead-in
  let gop: Buffer[] = []
  let gopBytes = 0
  let gopKey: Buffer | null = null
  let closed = false
  // a reader still waiting for its key picture asks again (an ask can be lost)
  let reask: ReturnType<typeof setInterval> | null = null
  const waiting = (): boolean => [...readers.values()].some((r) => r.waitKey)
  const ask = () => {
    if (!needKey || closed) return
    needKey()
    if (reask) return
    reask = setInterval(() => {
      if (closed || !waiting()) {
        if (reask) clearInterval(reask)
        reask = null
      } else needKey()
    }, o.reaskMs ?? 1000)
    reask.unref?.()
  }
  const server = net.createServer((sock) => {
    const catchUp = needKey ? shortCatchUp(gop.length, gopBytes) : gop.length > 0
    readers.set(sock, { waitKey: !catchUp, fresh: !catchUp })
    if (catchUp) {
      if (gopKey) lead(sock, gopKey)
      for (const b of gop) sock.write(b)
    } else ask()
    sock.on('error', () => undefined)
    sock.on('close', () => readers.delete(sock))
    sock.on('data', () => undefined) // ffmpeg sends nothing
    // behind, then caught up on what was already on its way: a fresh key picture, and on from there
    sock.on('drain', () => readers.get(sock)?.waitKey && ask())
  })
  server.maxConnections = 4
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenAt, () => {
      server.removeListener('error', reject)
      server.on('error', () => undefined)
      resolve({
        input,
        write: (p) => {
          const data = whole(p.data)
          if (p.key || codec === 'jpeg') {
            gop = []
            gopBytes = 0
            gopKey = p.key ? p.data : null
          }
          if (gop.length || p.key || codec === 'jpeg') {
            gop.push(data)
            gopBytes += data.length
            if (gopBytes > BEHIND) {
              gop = []
              gopBytes = 0
              gopKey = null
            }
          }
          for (const [sock, r] of readers) {
            if (r.waitKey && !(p.key || codec === 'jpeg')) continue
            if (sock.writableLength > BEHIND) {
              r.waitKey = true // behind: drop until the next key picture
              continue
            }
            r.waitKey = false
            // its first key picture: led in (a reader that fell behind and starts again needs none)
            if (r.fresh) {
              r.fresh = false
              if (p.key) lead(sock, p.data)
            }
            sock.write(data)
          }
        },
        readers: () => readers.size,
        close: () => {
          closed = true
          if (reask) clearInterval(reask)
          reask = null
          for (const s of readers.keys()) s.destroy()
          readers.clear()
          server.close()
        }
      })
    })
  })
}

// ---- The host: the list and the watches ----

export interface LinkStarted {
  codec: LinkCodec
  width: number
  height: number
  // key pictures can be asked for (the watch's needKey): they may come only when asked, so a reader
  // that needs one asks (Evani.Link 0.4.0 and later); absent: one comes every 2 seconds by itself
  canKey?: boolean
}

export interface LinkPicture {
  key: boolean
  width: number
  height: number
  data: Buffer
}

// The pictures since the last key one, kept while a reader's pipe is still opening: the reader then
// starts from the watch's own first key picture instead of waiting (or asking) for another.
export function holdPictures(codec: LinkCodec, maxBytes = 16 << 20): { add(p: LinkPicture): void; take(): LinkPicture[] } {
  let kept: LinkPicture[] = []
  let bytes = 0
  return {
    add(p) {
      if (p.key || codec === 'jpeg') {
        kept = []
        bytes = 0
      } else if (!kept.length) return
      kept.push(p)
      bytes += p.data.length
      if (bytes > maxBytes) {
        kept = []
        bytes = 0
      }
    },
    take() {
      const out = kept
      kept = []
      bytes = 0
      return out
    }
  }
}

export interface LinkConsumer {
  started?(s: LinkStarted): void // a new watch began (again): a new pipe, a new ffmpeg
  picture?(p: LinkPicture): void
  link?(state: LinkLinkState): void
  // The picture this consumer asks for (Evani.Link's full-screen view: its `remote_view.stream` query, linkViewCore.ts).
  // While such a consumer watches, the watch asks for that; otherwise the host's own wish (linkQueryFor).
  query?: string
}

export interface LinkHostDeps {
  api(): LinkApi | null // null: no agent on this PC (no api-endpoint.json)
  changed(): void
  log?(line: string): void
  now?(): number
  lostAfterMs?: number // no picture this long while connected: lost (tests: shorter)
  retryMs?: number
  query?: string // the stream's query (tests: jpeg only)
  // The picture lane (linkLaneCore.ts): the pictures on a thread of their own, so a held-up main thread no longer holds
  // them up. With it, consumers get `started` and `link` here and their pictures through openFeed or a lane page server
  // (never `picture`). Needs the agent's endpoint (Windows; a Mac's socket check runs on the main thread, so no lane).
  lane?: LinkLane | null
  endpoint?(): LinkEndpoint | null
  diagEveryMs?: number // the diagnostic line's period while a watch receives (default 10 s; 0: none)
}


// The diagnostic log's line for one watch (no on-screen readout; the owner, 21 Nov 2026: "Log it only"): what the
// sending PC says (encoder, graphics card or not, how the pictures travel, its rate, delay and stages, drops), what
// reached this PC's main side, how long this thread was held up, and what the lane saw and wrote.
export function linkDiagLine(o: { name: string; stats: any; mainFps: number; heldMs: number; lane: 'thread' | 'main' | 'none'; laneStats: LaneStats | null; state: string }): string {
  const s = o.stats ?? {}
  const n = (v: unknown, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 10 ** d) / 10 ** d) : '?')
  const st = s.stages_ms ?? {}
  const lat = s.latency_ms ?? {}
  const how = s.hardware === true ? 'graphics card' : s.hardware === false ? 'processor' : '?'
  const sender =
    s.type === 'stats'
      ? `sender: ${String(s.encoder ?? '?').slice(0, 80)} (${how}), ${s.transport ?? '?'}, ${n(s.fps, 0)} fps of ${n(s.expected, 0)}, ${n(s.kbps, 0)} kb/s, delay ${n(lat.p50)}/${n(lat.p95)} ms, capture ${n(st.capture)} encode ${n(st.encode)} send ${n(st.send)} network ${n(st.network)} ms, dropped ${n(s.dropped, 0)} late ${n(s.late, 0)} skipped ${n(s.skipped, 0)} (${n(s.dropped_percent, 2)}% overall), reconnects ${n(s.reconnects, 0)}, rtt ${n(s.rtt_ms)} ms`
      : 'sender: no summary yet'
  const l = o.laneStats
  const feeds = l?.feeds.length ? `, Live pipes ${l.feeds.map((f) => `${f.n} (gap ${f.maxGapMs} ms, ${f.readers} reader${f.readers === 1 ? '' : 's'})`).join(', ')}` : ''
  const pages = l?.pages.length ? `, view pages ${l.pages.map((p) => `${p.n} (gap ${p.maxGapMs} ms, ${p.skipped} skipped, ${p.pages} open)`).join(', ')}` : ''
  const lane = o.lane === 'none' ? 'lane: none (pictures on the main thread)' : `lane (${o.lane === 'thread' ? 'own thread' : 'main thread'}): received ${l ? `${l.received.n} (longest gap ${l.received.maxGapMs} ms)` : '?'}${feeds}${pages}`
  return `[link-screen] ${o.name} ${o.state}: ${sender}; this PC: ${n(o.mainFps)} pictures a second reached the main side, main thread held up ${Math.round(o.heldMs)} ms at most; ${lane}`
}

interface Watch {
  sourceId: string
  deviceId: string
  consumers: Set<LinkConsumer>
  state: LinkLinkState
  since: number
  everConnected: boolean
  message: string
  codec: string
  width: number
  height: number
  lastPicture: number
  frames: number[]
  gop: LinkPicture[] // the pictures since the last key one: a consumer that joins late starts from there
  gopBytes: number
  conn: { close(): void } | null
  retry: ReturnType<typeof setTimeout> | null
  stopped: boolean
  query: string // what this watch asked the sharing PC for
  // Evani.Link 0.4.0 and later (its `started` says how the pictures travel):
  canKey: boolean // a key picture can be asked for
  mends: boolean // the pictures have a connection of their own, which Evani.Link makes again by itself
  heard: number // when Evani.Link last sent anything on this stream (a picture, a summary, "stalled")
  held: boolean // lost, with the stream kept open while Evani.Link makes the connection again
  keyAsked: number
  health: LinkHealthView | null
  healthAt: number
  speed: LinkSpeed | null // the same summary's bitrate and round trip, for the sidebar's Evani.Link box
  stats: any // the last summary as it came (the diagnostic log)
  laneStats: LaneStats | null
  diagAt: number
}

// What Evani.App asks the sharing PC for: full HD at 60 pictures a second (the smoothest for a game),
// or, as a choice, a sharper picture up to 2560 x 1600 (LiveSettings.linkSharp). Evani.Link 0.2.2
// and later encode on the graphics card and cap this by the sharing PC's own picture quality (Best,
// Balanced, Low delay), and cap it to 1080p30 for an older sharing PC; before 0.2.2 the receiving
// Evani.Link passes it on as it is, so an older one on this PC gets the old 1080p30 wish.
export const LINK_QUERY = 'codec=h264,jpeg&max_fps=30&max_width=1920&max_height=1080'
export const LINK_QUERY_HQ = 'codec=h264,jpeg&max_fps=60&max_width=1920&max_height=1080'
export const LINK_QUERY_SHARP = 'codec=h264,jpeg&max_fps=60&max_width=2560&max_height=1600'
export function linkCapsRequests(agentVersion: string | null | undefined): boolean {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(agentVersion ?? '').trim())
  if (!m) return false
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
  return major > 0 || minor > 2 || (minor === 2 && patch >= 2)
}
export function linkQueryFor(agentVersion: string | null | undefined, sharp = false): string {
  return linkCapsRequests(agentVersion) ? (sharp ? LINK_QUERY_SHARP : LINK_QUERY_HQ) : LINK_QUERY
}

// Evani.Link's once-a-second summary (API.md section 6, `stats`) as the readout's values. A number
// that isn't one is "not measured", never 0.
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export function linkHealthOf(m: any): LinkHealthView {
  const own = m?.transport === 'fast'
  const expected = num(m?.total_expected)
  const delivered = num(m?.total_delivered)
  const counted = own && expected !== null && delivered !== null
  return {
    delayMs: num(m?.latency_ms?.p50),
    delayP95Ms: num(m?.latency_ms?.p95),
    fps: Math.max(0, Math.round(num(m?.fps) ?? 0)),
    dropped: counted ? Math.max(0, Math.round(expected - delivered)) : null,
    droppedPercent: counted ? (num(m?.dropped_percent) ?? (expected > 0 ? Math.max(0, (1 - delivered / expected) * 100) : 0)) : null,
    own,
    encoder: typeof m?.encoder === 'string' ? m.encoder.slice(0, 120) : '',
    hardware: typeof m?.hardware === 'boolean' ? m.hardware : null
  }
}

// The same summary's speed and response, for the sidebar's Evani.Link box (shared/linkDevice.ts linkSpeedWords): `kbps`
// (what arrived in the last second) and `rtt_ms` (the best recent round trip; not sent with the "classic" transport).
// These are the only link-speed figures Evani.Link 0.5.3 reports, and only while a screen is watched.
export function linkSpeedOf(m: any): LinkSpeed {
  const kbps = num(m?.kbps)
  const rtt = num(m?.rtt_ms)
  return { kbps: kbps !== null && kbps > 0 ? kbps : null, rttMs: rtt !== null && rtt >= 0 ? rtt : null }
}

// A link blip on the stream route (Evani.Link ec8e78d, 0.5.3): a link that isn't Ready for a moment (reconnecting,
// shaking hands, no direct path yet) answers 409, `link_not_ready` from 0.5.3 with `retry_after_ms`, plain `conflict`
// ("… isn't linked right now.") from 0.5.2. Neither is final while the PC is still paired: the watch keeps asking (it
// never gives up by itself; Evani.Link's own viewers ask for about 30 s), honouring the hint within these bounds. The watch
// ends only when its readers stop (the view closes, the capture stops).
export const LINK_BLIP_STATUS = 409
export function linkRetryDelay(err: LinkApiError | null, retryMs: number): number {
  const hint = err?.status === LINK_BLIP_STATUS ? err.retryAfterMs : undefined
  return hint ? Math.min(5000, Math.max(250, hint)) : retryMs
}

const KEY_ASK_GAP_MS = 300 // one ask serves every reader that joined in the same moment
const HEALTH_FRESH_MS = 3500 // a summary older than this isn't shown (they come once a second)

export function createLinkHost(d: LinkHostDeps) {
  const now = d.now ?? Date.now
  const lostAfter = d.lostAfterMs ?? 4000
  const retryMs = d.retryMs ?? 2000
  let agent: LinkAgentState = 'starting'
  let agentVersion: string | null = null // this PC's Evani.Link version ('' when it didn't say)
  let sharp = false // the sharper picture is asked for (LINK_QUERY_SHARP)
  let detail = ''
  let text = ''
  let sources: LinkSourceView[] = []
  let searching = false
  let events: { close(): void } | null = null
  let looking = false
  let recheck: ReturnType<typeof setTimeout> | null = null
  const watches = new Map<string, Watch>()
  let tick: ReturnType<typeof setInterval> | null = null
  let lastTick = 0
  let heldMax = 0 // the longest this thread was held up since the last diagnostic line (the host's clock)
  const diagEvery = d.diagEveryMs ?? 10_000
  const laneNow = (): LinkLane | null => (d.lane && d.endpoint ? d.lane : null)

  const setSources = (j: any) => {
    const list = Array.isArray(j?.sources) ? j.sources : []
    sources = list
      .slice(0, 50)
      .map((s: any) => {
        const id = String(s?.peer?.id ?? '').toLowerCase()
        const name = String(s?.peer?.name ?? '').slice(0, 120) || 'Another PC'
        return /^[0-9a-f]{64}$/.test(id) ? { id: linkSourceId(id, name), name, width: Number(s?.width) || 0, height: Number(s?.height) || 0 } : null
      })
      .filter(Boolean) as LinkSourceView[]
    text = typeof j?.text === 'string' ? j.text.slice(0, 300) : ''
  }

  const scheduleRecheck = (ms: number) => {
    if (recheck || !looking) return
    recheck = setTimeout(() => {
      recheck = null
      void look()
    }, ms)
    recheck.unref?.()
  }

  async function look(): Promise<void> {
    const api = d.api()
    if (!api) {
      agent = 'missing'
      agentVersion = null // asked again when it is back (it may have been updated meanwhile)
      detail = ''
      sources = []
      events?.close()
      events = null
      d.changed()
      scheduleRecheck(5000)
      return
    }
    searching = true
    d.changed()
    try {
      setSources(await api.get('/v1/screen/sources'))
      agent = 'ready'
      detail = ''
      // this PC's Evani.Link version decides how much picture to ask for (linkQueryFor)
      if (agentVersion === null) {
        try {
          const st = await api.get('/v1/status')
          agentVersion = typeof st?.agent_version === 'string' ? st.agent_version : ''
        } catch {
          agentVersion = ''
        }
        askAgain() // a watch that began before the version was known asked for the old, smaller picture
      }
      if (!events && looking) {
        events = api.events(
          (e) => {
            if (e?.type === 'screen_sources') {
              setSources(e.sources)
              d.changed()
            }
          },
          () => {
            events = null
            scheduleRecheck(3000)
          }
        )
      }
    } catch (e) {
      const err = e as LinkApiError
      agent = err.status === 0 ? 'missing' : err.status === 404 && err.code !== 'unknown_peer' ? 'old' : 'broken'
      if (agent === 'missing') agentVersion = null
      detail = agent === 'broken' ? err.message : ''
      sources = []
      scheduleRecheck(5000)
    } finally {
      searching = false
      d.changed()
    }
  }

  // ---- one watch ----

  const setState = (w: Watch, s: LinkLinkState, message = w.message) => {
    if (w.state === s && w.message === message) return
    w.state = s
    w.message = message
    w.since = now()
    for (const c of w.consumers) c.link?.(s)
    d.changed()
  }

  const lose = (w: Watch, message: string, err: LinkApiError | null = null) => {
    w.conn?.close()
    w.conn = null
    w.held = false
    w.health = null
    if (w.stopped) return
    // never connected yet: still connecting (with Evani.Link's reason), until it has failed a while
    if (!w.everConnected && now() - w.since < lostAfter) w.message = message
    else setState(w, 'lost', message)
    d.changed()
    if (!w.retry)
      w.retry = setTimeout(() => {
        w.retry = null
        if (!w.stopped) open(w)
      }, linkRetryDelay(err, retryMs))
  }

  const startedOf = (w: Watch): LinkStarted => ({ codec: w.codec as LinkCodec, width: w.width, height: w.height, ...(w.canKey ? { canKey: true } : {}) })

  // What is asked of the sharing PC now, and the watches that asked for something else (the sharper
  // picture was switched, or this PC's Evani.Link version came in after they began): those start
  // again with the new wish. Evani.Link sends a new `started`, and their readers start again.
  const wish = (): string => d.query ?? linkQueryFor(agentVersion, sharp)
  // A consumer's own wish (the full-screen view's) comes first.
  const wishFor = (w: Watch): string => [...w.consumers].find((c) => c.query)?.query ?? wish()
  const askAgain = () => {
    for (const w of watches.values()) {
      if (w.stopped || !w.conn || w.query === wishFor(w)) continue
      w.conn.close()
      w.conn = null
      open(w)
    }
  }

  // Lost, but Evani.Link is making the pictures' connection again by itself: the stream stays open
  // (closing it would only start that again), and `resumed` or a new `started` brings them back.
  const hold = (w: Watch, message: string) => {
    w.held = true
    w.health = null
    setState(w, 'lost', message)
  }

  // The pictures are back on the stream that was kept open: readers start again, at the key picture
  // that comes next.
  const backOnHeld = (w: Watch) => {
    w.held = false
    w.lastPicture = now()
    w.frames = []
    w.gop = []
    w.gopBytes = 0
    setState(w, 'reconnected', '')
    for (const c of w.consumers) c.started?.(startedOf(w))
  }

  // Asks the sharing PC for a key picture now (a reader needs one to start from). One ask serves
  // every reader of the moment; an Evani.Link that has no such request sends them every 2 seconds.
  const askKey = (w: Watch) => {
    if (!w.canKey || w.stopped || !w.conn) return
    const t = now()
    if (t - w.keyAsked < KEY_ASK_GAP_MS) return
    w.keyAsked = t
    const api = d.api()
    if (!api) return
    api.post(`/v1/screen/sources/${w.deviceId}/key`).catch((e: LinkApiError) => {
      if (e?.status === 404 && e.code !== 'unknown_peer') w.canKey = false
      else d.log?.(`Evani.Link key picture: ${e?.message ?? 'no answer'}`)
    })
  }

  d.lane?.onNeedKey((dev) => {
    const w = watches.get(dev)
    if (w) askKey(w)
  })
  d.lane?.onStats((dev, st) => {
    const w = watches.get(dev)
    if (w) w.laneStats = st
  })

  function open(w: Watch): void {
    const api = d.api()
    if (!api) return lose(w, 'Evani.Link isn’t running on this PC.')
    let started = false
    w.held = false
    w.query = wishFor(w)
    const route = `/v1/screen/sources/${w.deviceId}/stream?${w.query}`
    // One JSON record of the stream (at: when it arrived; the lane's clock when the lane read it). false: the watch ended.
    const onJson = (m: any, at: number): boolean => {
      w.heard = at
      if (m?.type === 'started') {
        started = true
        w.codec = m.codec === 'jpeg' ? 'jpeg' : 'h264'
        w.width = Number(m.width) || 0
        w.height = Number(m.height) || 0
        w.canKey = typeof m.transport === 'string'
        w.mends = m.transport === 'fast'
        w.held = false
        w.health = null
        w.speed = null
        w.lastPicture = at
        w.frames = []
        w.gop = []
        w.gopBytes = 0
        const back = w.everConnected
        w.everConnected = true
        setState(w, back ? 'reconnected' : 'connected', '')
        for (const c of w.consumers) c.started?.(startedOf(w))
      } else if (m?.type === 'ended') {
        lose(w, typeof m.message === 'string' ? m.message.slice(0, 300) : '')
        return false
      } else if (m?.type === 'stats' && started) {
        w.health = linkHealthOf(m)
        w.speed = linkSpeedOf(m)
        w.stats = m
        w.healthAt = now()
      } else if (m?.type === 'stalled' && started) {
        // Evani.Link noticed first (after about a second): the pictures stay as they are until
        // they have been away for `lostAfter`, as with any source; its sentence is kept for then
        if (typeof m.message === 'string') w.message = m.message.slice(0, 300)
      } else if (m?.type === 'resumed' && started) {
        if (w.held) backOnHeld(w)
        else {
          // a short drop, mended before it showed as lost: the readers carry on at the key picture
          w.lastPicture = at
          if (w.message) {
            w.message = ''
            d.changed()
          }
        }
      }
      return true
    }
    // `n` pictures came, the newest at `at`, of this size.
    const onPictures = (n: number, at: number, width: number, height: number) => {
      if (w.held) backOnHeld(w) // (a picture before its "resumed": the same thing)
      w.heard = at
      w.lastPicture = at
      for (let i = 0; i < Math.min(n, 120); i++) w.frames.push(at)
      while (w.frames.length && at - w.frames[0] > 2000) w.frames.shift()
      if (width && height && (width !== w.width || height !== w.height)) {
        w.width = width
        w.height = height
        d.changed()
      }
    }
    const onEnd = (err: LinkApiError | null) => {
      if (w.stopped) return
      // a 409 is a link blip (linkRetryDelay): "Reconnecting…", with Evani.Link's words, and asked again
      lose(w, err ? err.message : w.message, err)
    }
    const lane = laneNow()
    if (lane) {
      // (its pipes and pages wait for the lane's pictures: never this thread's)
      const ep = d.endpoint?.() ?? null
      if (!ep) return lose(w, 'Evani.Link isn’t running on this PC.')
      // The pictures stay in the lane (its pipes and pages); here only the records and the count.
      w.conn = lane.stream(w.deviceId, ep, route, {
        json: (m, at) => void onJson(m, at),
        pictures: (m) => {
          if (started) onPictures(m.n, m.at, m.width, m.height)
        },
        end: onEnd
      })
      return
    }
    const reader = new LinkRecordReader()
    w.conn = api.stream(
      route,
      (chunk) => {
        let recs: LinkRecord[]
        try {
          recs = reader.push(chunk)
        } catch (e) {
          return lose(w, (e as Error).message)
        }
        for (const r of recs) {
          if (r.type === 'json') {
            if (!onJson(r.msg, now())) return
          } else if (started) {
            onPictures(1, now(), r.width, r.height)
            const pic: LinkPicture = { key: r.key, width: r.width, height: r.height, data: r.data }
            if (r.key || w.codec === 'jpeg') {
              w.gop = []
              w.gopBytes = 0
            }
            if (w.gop.length || r.key || w.codec === 'jpeg') {
              w.gop.push(pic)
              w.gopBytes += r.data.length
              if (w.gopBytes > 16 << 20) {
                w.gop = []
                w.gopBytes = 0
              }
            }
            for (const c of w.consumers) c.picture?.(pic)
          }
        }
      },
      onEnd
    )
  }

  const ensureTick = () => {
    if (tick || !watches.size) return
    lastTick = now()
    tick = setInterval(() => {
      heldMax = Math.max(heldMax, now() - lastTick - 1000)
      lastTick = now()
      // The pictures (or the lane's count of them) that came while this thread was held up are still waiting to be
      // read when this tick runs: a clock tick comes before them in the event loop. So the look waits for them (an
      // immediate runs after what came in has been read). Before 21 Nov 2026 a held-up main thread of 4 s or more
      // counted as a lost picture here, and the watch was dropped and started again ("sending again" in Evani.Live).
      setImmediate(lookAtWatches)
    }, 1000)
    tick.unref?.()
  }

  // The clock's look at every watch: lost, held, the diagnostic line.
  function lookAtWatches(): void {
    if (!tick) return
    const t = now()
    let logged = false
    for (const w of watches.values()) {
      if (w.stopped) continue
      if ((w.state === 'connected' || w.state === 'reconnected') && t - w.lastPicture > lostAfter) {
        // the pictures have a connection of their own and Evani.Link still talks on this stream:
        // it is making that connection again by itself, so the stream is kept; else start it again
        if (w.mends && w.conn && t - w.heard <= lostAfter) hold(w, w.message)
        else lose(w, '')
      } else if (w.held && t - w.heard > lostAfter) lose(w, w.message) // Evani.Link went quiet as well
      else if (w.state === 'connecting' && !w.everConnected && t - w.since > lostAfter) setState(w, 'lost')
      if (diagEvery > 0 && t - w.diagAt >= diagEvery) {
        w.diagAt = t
        const fps = w.frames.length > 1 ? ((w.frames.length - 1) * 1000) / Math.max(1, w.frames[w.frames.length - 1] - w.frames[0]) : 0
        const lane = laneNow()
        if (w.state !== 'connecting') d.log?.(linkDiagLine({ name: linkNameOf(w.sourceId) || 'the other PC', stats: w.stats, mainFps: fps, heldMs: Math.max(0, heldMax), lane: lane ? (lane.inThread ? 'main' : 'thread') : 'none', laneStats: w.laneStats, state: w.state }))
        logged = true
      }
    }
    if (logged) heldMax = 0
    if (watches.size) d.changed() // the rate shown
  }

  // needKey: a reader of this consumer has to wait for a key picture (PictureFeed's needKey).
  function watch(sourceId: string, c: LinkConsumer): { stop(): void; needKey(): void } | null {
    const deviceId = linkDeviceOf(sourceId)
    if (!deviceId) return null
    let w = watches.get(deviceId)
    const handle = { stop: () => unwatch(deviceId, c), needKey: () => void (watches.get(deviceId) && askKey(watches.get(deviceId) as Watch)) }
    if (!w) {
      w = { sourceId, deviceId, consumers: new Set([c]), state: 'connecting', since: now(), everConnected: false, message: '', codec: '', width: 0, height: 0, lastPicture: 0, frames: [], gop: [], gopBytes: 0, conn: null, retry: null, stopped: false, query: '', canKey: false, mends: false, heard: 0, held: false, keyAsked: 0, health: null, healthAt: 0, speed: null, stats: null, laneStats: null, diagAt: now() }
      watches.set(deviceId, w)
      open(w)
      ensureTick()
      d.changed()
      return handle
    } else if (c.query && w.conn && w.query !== c.query) {
      // a consumer with its own wish (the full-screen view): the watch starts again with it, and every consumer
      // gets the new `started`
      w.consumers.add(c)
      w.conn.close()
      w.conn = null
      open(w)
      d.changed()
      return handle
    } else if (w.state === 'connected' || w.state === 'reconnected') {
      // a consumer joins a running watch: it starts at once from the last key picture when that is
      // close (or key pictures can't be asked for); when it is far back, a fresh one is asked for
      w.consumers.add(c)
      c.started?.(startedOf(w))
      // with the lane, its pipes and pages start from its own pictures since the last key one (or ask for one)
      if (laneNow()) {
        d.changed()
        return handle
      }
      if (!w.canKey || shortCatchUp(w.gop.length, w.gopBytes)) for (const p of w.gop) c.picture?.(p)
      else askKey(w)
      d.changed()
      return handle
    }
    w.consumers.add(c)
    d.changed()
    return handle
  }

  function unwatch(deviceId: string, c: LinkConsumer): void {
    const w = watches.get(deviceId)
    if (!w) return
    w.consumers.delete(c)
    if (w.consumers.size) {
      // the one with its own wish went: the others' picture is asked for again
      if (w.conn && w.query !== wishFor(w)) {
        w.conn.close()
        w.conn = null
        open(w)
      }
      return
    }
    w.stopped = true
    w.conn?.close() // closing the request stops the other PC's capture at once (API.md 6)
    w.conn = null
    if (w.retry) clearTimeout(w.retry)
    watches.delete(deviceId)
    if (!watches.size && tick) {
      clearInterval(tick)
      tick = null
    }
    d.changed()
  }

  const linkView = (sourceId: string | null): LinkLinkView | null => {
    const deviceId = sourceId ? linkDeviceOf(sourceId) : null
    const w = deviceId ? watches.get(deviceId) : null
    if (!w || !sourceId) return null
    const fps = w.frames.length > 1 ? ((w.frames.length - 1) * 1000) / Math.max(1, w.frames[w.frames.length - 1] - w.frames[0]) : 0
    const receiving = w.state === 'connected' || w.state === 'reconnected'
    const health = receiving && w.health && now() - w.healthAt <= HEALTH_FRESH_MS ? w.health : null
    return { sourceId, state: w.state, width: w.width, height: w.height, fps: Math.round(fps * 10) / 10, codec: w.codec, since: w.since, message: w.message, ...(health ? { health } : {}) }
  }

  return {
    agent: () => agent,
    find(on: boolean): void {
      looking = on
      if (on) void look()
      else {
        events?.close()
        events = null
        if (recheck) clearTimeout(recheck)
        recheck = null
      }
    },
    look,
    has: (sourceId: string): boolean => {
      const id = linkDeviceOf(sourceId)
      return !!id && sources.some((s) => linkDeviceOf(s.id) === id)
    },
    watch,
    state: (sourceId: string): LinkLinkState | null => {
      const id = linkDeviceOf(sourceId)
      return id ? (watches.get(id)?.state ?? null) : null
    },
    // The link's speed and response to one PC (its Evani.Link device id), while its screen is received and the summary
    // is fresh; null otherwise (no watch, lost, or an Evani.Link that sends no summary): the box then shows no readout.
    speed: (deviceId: string): LinkSpeed | null => {
      const w = watches.get(String(deviceId).toLowerCase())
      if (!w || !w.speed || (w.state !== 'connected' && w.state !== 'reconnected') || now() - w.healthAt > HEALTH_FRESH_MS) return null
      return w.speed
    },
    // Evani.Live's picture pipe for a watch's pictures (from its `started`): the lane's, or one on this thread fed by
    // the consumer's own `picture` (without the lane).
    openFeed(s: LinkStarted, sourceId: string, needKey: () => void): Promise<PictureFeed> {
      const lane = laneNow()
      const dev = linkDeviceOf(sourceId)
      if (lane && dev) return lane.feed(dev, s.codec, !!s.canKey)
      return openPictureFeed(s.codec, undefined, undefined, s.canKey ? { needKey } : {})
    },
    // The pictures go through the lane (its own thread, or this one), not through the consumers' `picture`.
    laned: (): boolean => !!laneNow(),
    view: (pickedId: string | null): LinkView => ({ ...EMPTY_LINK_VIEW, agent, detail, sources, searching, text, link: linkView(pickedId), ...(agent === 'ready' && linkCapsRequests(agentVersion) ? { sharpOffered: true } : {}) }),
    // The sharper picture, up to 1440p, instead of full HD (LiveSettings.linkSharp). A watch running
    // now starts again with the new wish: Evani.Link sends a new `started`, and its readers start again.
    setSharp(on: boolean): void {
      if (sharp === on) return
      sharp = on
      askAgain()
    },
    close(): void {
      looking = false
      events?.close()
      events = null
      if (recheck) clearTimeout(recheck)
      recheck = null
      for (const w of [...watches.values()]) for (const c of [...w.consumers]) unwatch(w.deviceId, c)
    }
  }
}

export type LinkHost = ReturnType<typeof createLinkHost>
