// Talking to an Android emulator's own control endpoint (its gRPC server,
// started with `-grpc <port>`): the phone's screen as a stream of pictures, and
// touches, keys and the scroll wheel back. Written from the platform's public
// interface (emulator_controller.proto in the SDK's emulator/lib folder) with
// Node's built-in http2 and a few lines of protocol-buffer encoding: no
// libraries.
//
// gRPC over HTTP/2: a POST to /<package>.<Service>/<method>, content-type
// application/grpc, each message framed as [0][4-byte big-endian length][bytes],
// and the call's result in the trailers (grpc-status, grpc-message).
//
// No Electron here: the phones' process (androidStreamProcess.ts), the main
// process and the tests all load it.

import http2 from 'node:http2'

// ---- Protocol buffers: just the wire format ----

// A message being written: fields in order, zero values left out (proto3).
export class ProtoWriter {
  private parts: Uint8Array[] = []
  private size = 0

  private push(b: Uint8Array): void {
    this.parts.push(b)
    this.size += b.length
  }

  private key(field: number, wire: number): void {
    this.push(varint(field * 8 + wire))
  }

  // int32, uint32, uint64, bool and enums (negative numbers as 10-byte varints).
  int(field: number, v: number | bigint | boolean | undefined): this {
    if (v === undefined || v === 0 || v === false || v === 0n) return this
    this.key(field, 0)
    this.push(varint(typeof v === 'boolean' ? 1 : v))
    return this
  }

  bytes(field: number, v: Uint8Array | undefined): this {
    if (!v || !v.length) return this
    this.key(field, 2)
    this.push(varint(v.length))
    this.push(v)
    return this
  }

  string(field: number, v: string | undefined): this {
    return v ? this.bytes(field, Buffer.from(v, 'utf8')) : this
  }

  // A nested message (written even when empty, so "this oneof is set" survives).
  message(field: number, w: ProtoWriter | undefined): this {
    if (!w) return this
    const b = w.finish()
    this.key(field, 2)
    this.push(varint(b.length))
    this.push(b)
    return this
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.size)
    let at = 0
    for (const p of this.parts) {
      out.set(p, at)
      at += p.length
    }
    return out
  }
}

export function varint(value: number | bigint): Uint8Array {
  let v = BigInt.asUintN(64, BigInt(value))
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return Uint8Array.from(out)
}

export type ProtoValue = { wire: 0; value: bigint } | { wire: 1; value: Uint8Array } | { wire: 2; value: Uint8Array } | { wire: 5; value: Uint8Array }

// A message read: field number -> its values in order (bytes are views, not copies).
export function readProto(buf: Uint8Array): Map<number, ProtoValue[]> {
  const fields = new Map<number, ProtoValue[]>()
  let at = 0
  const readVarint = (): bigint => {
    let result = 0n
    let shift = 0n
    for (;;) {
      if (at >= buf.length) throw new Error('truncated varint')
      const b = buf[at++]
      result |= BigInt(b & 0x7f) << shift
      if (!(b & 0x80)) return result
      shift += 7n
      if (shift > 70n) throw new Error('varint too long')
    }
  }
  while (at < buf.length) {
    const key = Number(readVarint())
    const field = key >>> 3
    const wire = key & 7
    let v: ProtoValue
    if (wire === 0) v = { wire, value: readVarint() }
    else if (wire === 2) {
      const len = Number(readVarint())
      if (at + len > buf.length) throw new Error('truncated field')
      v = { wire, value: buf.subarray(at, at + len) }
      at += len
    } else if (wire === 1 || wire === 5) {
      const len = wire === 1 ? 8 : 4
      if (at + len > buf.length) throw new Error('truncated field')
      v = { wire, value: buf.subarray(at, at + len) }
      at += len
    } else throw new Error(`unsupported wire type ${wire}`)
    const list = fields.get(field)
    if (list) list.push(v)
    else fields.set(field, [v])
  }
  return fields
}

const firstInt = (m: Map<number, ProtoValue[]>, field: number): number => {
  const v = m.get(field)?.[0]
  return v && v.wire === 0 ? Number(BigInt.asIntN(64, v.value)) : 0
}
const firstBytes = (m: Map<number, ProtoValue[]>, field: number): Uint8Array | null => {
  const v = m.get(field)?.[0]
  return v && v.wire === 2 ? v.value : null
}

// ---- The messages App Studio uses ----

export const IMAGE_FORMAT = { PNG: 0, RGBA8888: 1, RGB888: 2 } as const

export function imageFormat(o: { format: number; width?: number; height?: number; display?: number }): Uint8Array {
  return new ProtoWriter()
    .int(1, o.format)
    .int(3, Math.max(0, Math.round(o.width ?? 0)))
    .int(4, Math.max(0, Math.round(o.height ?? 0)))
    .int(5, o.display ?? 0)
    .finish()
}

export interface EmulatorImage {
  width: number
  height: number
  format: number
  rotation: number // 0 portrait, 1 landscape, 2 reverse portrait, 3 reverse landscape
  seq: number
  pixels: Uint8Array // a view into the received message
}

export function decodeImage(buf: Uint8Array): EmulatorImage {
  const m = readProto(buf)
  const fmt = firstBytes(m, 1)
  const f = fmt ? readProto(fmt) : new Map<number, ProtoValue[]>()
  const rot = firstBytes(f, 2)
  return {
    format: firstInt(f, 1),
    width: firstInt(f, 3) || firstInt(m, 2),
    height: firstInt(f, 4) || firstInt(m, 3),
    rotation: rot ? firstInt(readProto(rot), 1) : 0,
    seq: firstInt(m, 5),
    pixels: firstBytes(m, 4) ?? new Uint8Array(0)
  }
}

export interface TouchPoint {
  x: number // the display's own pixels
  y: number
  id: number
  pressure: number // 0 lifts the finger
}

function touchMessage(t: TouchPoint): ProtoWriter {
  return new ProtoWriter()
    .int(1, Math.round(t.x))
    .int(2, Math.round(t.y))
    .int(3, t.id)
    .int(4, Math.round(t.pressure))
    .int(5, t.pressure > 0 ? 6 : 0) // touch_major: a fingertip
}

export function touchEvent(touches: TouchPoint[], display = 0): Uint8Array {
  return touchEventWriter(touches, display).finish()
}

function touchEventWriter(touches: TouchPoint[], display = 0): ProtoWriter {
  const w = new ProtoWriter()
  for (const t of touches) w.message(1, touchMessage(t))
  return w.int(2, display)
}

export const KEY_EVENT = { down: 0, up: 1, press: 2 } as const
export const KEY_CODE_TYPE = { Usb: 0, Evdev: 1 } as const

export interface KeyInput {
  eventType: number
  key?: string // a W3C key name ("Enter", "Backspace", "a")
  text?: string // characters to type
  evdev?: number // a Linux key code (e.g. 158 KEY_BACK)
}

function keyWriter(k: KeyInput): ProtoWriter {
  return new ProtoWriter()
    .int(1, k.evdev !== undefined ? KEY_CODE_TYPE.Evdev : 0)
    .int(2, k.eventType)
    .int(3, k.evdev)
    .string(4, k.key)
    .string(5, k.text)
}

export function keyboardEvent(k: KeyInput): Uint8Array {
  return keyWriter(k).finish()
}

// InputEvent's oneof: 1 key, 2 touch, 6 wheel.
export function inputEvent(e: { key?: KeyInput; touches?: TouchPoint[]; wheel?: { dx: number; dy: number } }): Uint8Array {
  const w = new ProtoWriter()
  if (e.key) w.message(1, keyWriter(e.key))
  else if (e.touches) w.message(2, touchEventWriter(e.touches))
  else if (e.wheel) w.message(6, new ProtoWriter().int(1, Math.round(e.wheel.dx)).int(2, Math.round(e.wheel.dy)))
  return w.finish()
}

export interface EmulatorStatus {
  version: string
  uptimeMs: number
  booted: boolean
  heartbeat: number
}

export function decodeStatus(buf: Uint8Array): EmulatorStatus {
  const m = readProto(buf)
  const version = firstBytes(m, 1)
  return { version: version ? Buffer.from(version).toString('utf8') : '', uptimeMs: firstInt(m, 2), booted: firstInt(m, 3) === 1, heartbeat: firstInt(m, 6) }
}

// ---- gRPC framing ----

export function grpcFrame(message: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + message.length)
  out[0] = 0
  out.writeUInt32BE(message.length, 1)
  out.set(message, 5)
  return out
}

// Turns the response's data chunks back into whole messages.
export class GrpcReader {
  private chunks: Buffer[] = []
  private have = 0
  private readonly maxMessage: number
  constructor(maxMessage = 64 * 1024 * 1024) {
    this.maxMessage = maxMessage
  }

  push(chunk: Buffer): Uint8Array[] {
    this.chunks.push(chunk)
    this.have += chunk.length
    const out: Uint8Array[] = []
    for (;;) {
      if (this.have < 5) return out
      const head = this.peek(5)
      if (head[0] !== 0) throw new Error('compressed gRPC messages are not supported')
      const len = head.readUInt32BE(1)
      if (len > this.maxMessage) throw new Error('gRPC message too large')
      if (this.have < 5 + len) return out
      const all = this.take(5 + len)
      out.push(all.subarray(5))
    }
  }

  private peek(n: number): Buffer {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n)
    const joined = Buffer.concat(this.chunks)
    this.chunks = [joined]
    return joined.subarray(0, n)
  }

  private take(n: number): Buffer {
    let first = this.chunks[0]
    if (first.length < n) {
      first = Buffer.concat(this.chunks)
      this.chunks = [first]
    }
    const out = first.subarray(0, n)
    if (first.length === n) this.chunks.shift()
    else this.chunks[0] = first.subarray(n)
    this.have -= n
    return out
  }
}

// ---- The client ----

const SERVICE = '/android.emulation.control.EmulatorController/'
const GRPC_OK = '0'

export class GrpcError extends Error {
  readonly code: number
  constructor(message: string, code: number) {
    super(message)
    this.code = code
  }
}

export interface ScreenStream {
  cancel(): void
}

export interface InputStream {
  send(e: Parameters<typeof inputEvent>[0]): boolean // false: the stream has closed
  close(): void
}

export interface EmulatorClient {
  readonly port: number
  status(timeoutMs?: number): Promise<EmulatorStatus>
  screenshot(o: { width?: number; height?: number; format?: number }, timeoutMs?: number): Promise<EmulatorImage>
  streamScreen(o: { width?: number; height?: number; format?: number }, onImage: (img: EmulatorImage) => void, onEnd: (error: Error | null) => void): ScreenStream
  touch(touches: TouchPoint[]): Promise<void>
  key(k: KeyInput): Promise<void>
  inputStream(onEnd?: (error: Error | null) => void): InputStream
  close(): void
  readonly closed: boolean
}

export function connectEmulator(o: { port: number; token?: string; host?: string }): EmulatorClient {
  const session = http2.connect(`http://${o.host ?? '127.0.0.1'}:${o.port}`, {
    settings: { initialWindowSize: 16 * 1024 * 1024, maxFrameSize: 1024 * 1024 }
  })
  let closed = false
  session.on('error', () => {
    closed = true
  })
  session.on('close', () => {
    closed = true
  })
  session.on('connect', () => {
    try {
      session.setLocalWindowSize(64 * 1024 * 1024)
    } catch {
      // older Node: the default window
    }
  })
  session.unref()

  const headers = (method: string): http2.OutgoingHttpHeaders => ({
    ':method': 'POST',
    ':path': SERVICE + method,
    'content-type': 'application/grpc',
    te: 'trailers',
    ...(o.token ? { authorization: `Bearer ${o.token}` } : {})
  })

  // One call: the request's messages in, each answer out, then the status.
  function call(method: string, onMessage: (m: Uint8Array) => void, onEnd: (e: Error | null) => void): http2.ClientHttp2Stream {
    const req = session.request(headers(method), { endStream: false })
    const reader = new GrpcReader()
    let status: string | undefined
    let message = ''
    let done = false
    const finish = (e: Error | null) => {
      if (done) return
      done = true
      onEnd(e)
    }
    req.on('response', (h) => {
      if (h['grpc-status'] !== undefined) {
        status = String(h['grpc-status'])
        message = String(h['grpc-message'] ?? '')
      }
    })
    req.on('trailers', (t) => {
      status = String(t['grpc-status'] ?? status ?? '')
      message = decodeURIComponent(String(t['grpc-message'] ?? message ?? ''))
    })
    req.on('data', (chunk: Buffer) => {
      try {
        for (const m of reader.push(chunk)) onMessage(m)
      } catch (e) {
        req.close(http2.constants.NGHTTP2_CANCEL)
        finish(e as Error)
      }
    })
    req.on('error', (e) => finish(e))
    req.on('close', () => {
      if (status === undefined || status === GRPC_OK || status === '1' /* cancelled by us */) finish(null)
      else finish(new GrpcError(message || `gRPC status ${status}`, Number(status)))
    })
    return req
  }

  function unary(method: string, body: Uint8Array, timeoutMs = 10_000): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      let answer: Uint8Array | null = null
      const req = call(
        method,
        (m) => (answer = m),
        (e) => {
          clearTimeout(timer)
          if (e) reject(e)
          else if (answer) resolve(answer)
          else reject(new GrpcError('no answer', 2))
        }
      )
      const timer = setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL)
        reject(new GrpcError('timed out', 4))
      }, timeoutMs)
      req.end(grpcFrame(body))
    })
  }

  return {
    port: o.port,
    get closed() {
      return closed || session.closed || session.destroyed
    },
    status: async (timeoutMs) => decodeStatus(await unary('getStatus', new Uint8Array(0), timeoutMs)),
    screenshot: async (f, timeoutMs) => decodeImage(await unary('getScreenshot', imageFormat({ format: f.format ?? IMAGE_FORMAT.RGBA8888, width: f.width, height: f.height }), timeoutMs ?? 15_000)),
    streamScreen(f, onImage, onEnd) {
      const req = call(
        'streamScreenshot',
        (m) => {
          try {
            onImage(decodeImage(m))
          } catch {
            // a damaged frame: skip it
          }
        },
        onEnd
      )
      req.end(grpcFrame(imageFormat({ format: f.format ?? IMAGE_FORMAT.RGBA8888, width: f.width, height: f.height })))
      return {
        cancel: () => {
          if (!req.closed) req.close(http2.constants.NGHTTP2_CANCEL)
        }
      }
    },
    touch: async (touches) => {
      await unary('sendTouch', touchEvent(touches))
    },
    key: async (k) => {
      await unary('sendKey', keyboardEvent(k))
    },
    inputStream(onEnd) {
      let open = true
      const req = call(
        'streamInputEvent',
        () => {},
        (e) => {
          open = false
          onEnd?.(e)
        }
      )
      return {
        send: (e) => {
          if (!open || req.closed || req.destroyed) return false
          req.write(grpcFrame(inputEvent(e)))
          return true
        },
        close: () => {
          open = false
          if (!req.closed) req.end()
        }
      }
    },
    close() {
      closed = true
      if (!session.closed && !session.destroyed) session.close()
    }
  }
}
