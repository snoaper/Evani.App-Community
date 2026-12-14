// Listening to the other PC's microphone inside Evani.App (Evani.Link 0.6.4, its API.md section 12), the part without
// Electron: src/main/linkPair.ts wires it in, the window plays what it sends (src/renderer/src/linkMicPlayer.ts).
//
//   - Only while "Allow peripherals" is on (linkPeripheralsCore.ts) and only on the owner's own "Listen" click: the other
//     PC's microphone opens only while someone listens, and both PCs playing each other at once would howl, so nothing
//     listens by itself. Switching Allow peripherals off (on either PC) stops it at once: the request is closed before
//     anything else is done, and the window is told to stop playing.
//   - GET /v1/mic/sources/{id}/stream needs the full token (api-token, liveLinkCore.ts readLinkEndpoint): a read-only
//     token gets 403. Records as the screen stream's: 4-byte big-endian length, then the body; body[0] = 1 JSON
//     (started, stalled, resumed, ended), 3 sound (flags, seq, pts_us, captured_unix_ms, then 960 samples s16le mono
//     at 48 kHz, 20 ms). Unknown records are skipped.
//   - A link blip (409 link_not_ready) is asked again while the owner still listens; "stalled" keeps the request open
//     (the window plays silence); "ended" ends it with its plain message.
//   - "ended" because the other PC's microphone stopped (reason capture_failed: on Evani.Link 0.6.4 a single short
//     dropout, "A buffer underrun or overrun occurred.", ends it) is asked again quietly MIC_CAPTURE_RETRIES times, a
//     short pause apart, with the paused line meanwhile and the listening line again once sound comes back; only then
//     is its message shown (the owner's default, 19 Nov 2026: retry quietly a few times, then show the error and stop).
//   - Nothing is recorded or kept: each 20 ms of sound goes to the window and is gone.

import type { LinkApi, LinkApiError } from './liveLinkCore'

export const MIC_RATE = 48_000
export const MIC_FRAME_SAMPLES = 960
// The other PC's microphone stopped: asked again this many times before its message is shown; the count starts over
// once sound has run this long since the last time.
export const MIC_CAPTURE_RETRIES = 3
export const MIC_CAPTURE_RETRY_RESET_MS = 60_000
const MAX_MIC_RECORD = 64 << 10
const PC_ID = /^[0-9a-f]{64}$/

export type MicRecord =
  | { type: 'json'; msg: any }
  | { type: 'sound'; lost: boolean; seq: number; ptsUs: number; capturedMs: number; pcm: Buffer }

// Splits the stream into records. Throws on a record too big to be sound.
export class MicRecordReader {
  private buf: Buffer = Buffer.alloc(0)
  push(chunk: Buffer): MicRecord[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: MicRecord[] = []
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0)
      if (len < 1 || len > MAX_MIC_RECORD) throw new Error('Evani.Link sent a sound record that couldn’t be read.')
      if (this.buf.length < 4 + len) break
      const body = this.buf.subarray(4, 4 + len)
      this.buf = this.buf.subarray(4 + len)
      if (body[0] === 1) {
        try {
          out.push({ type: 'json', msg: JSON.parse(body.subarray(1).toString('utf8')) })
        } catch {}
      } else if (body[0] === 3 && body.length >= 26 && (body.length - 26) % 2 === 0) {
        out.push({
          type: 'sound',
          lost: (body[1] & 1) === 1,
          seq: Number(body.readBigUInt64BE(2)),
          ptsUs: Number(body.readBigUInt64BE(10)),
          capturedMs: Number(body.readBigUInt64BE(18)),
          pcm: Buffer.from(body.subarray(26))
        })
      }
    }
    return out
  }
}

// What the window is sent (the channel linkMic:play): never a device id.
export type MicPlay = { kind: 'start'; rate: number; from: string } | { kind: 'pcm'; lost: boolean; pcm: Uint8Array } | { kind: 'silence' } | { kind: 'stop'; why: string }

export interface MicDeps {
  api(): LinkApi | null | Promise<LinkApi | null> // this PC's own agent, checked, with the full token (null: not running)
  play(m: MicPlay): void // to the window
  changed(): void // the card's view changed (listening, its line)
  log(line: string): void
  retryMs?: number // a link blip, asked again after (tests give less)
  now?: () => number // the clock (tests give their own)
}

export interface MicView {
  listening: boolean
  from: string // the PC heard ('' when none)
  line: string // a plain line under the switch ('' when none)
}

export const micLine = {
  listening: (name: string) => `Listening to ${name}’s microphone in Evani.App.`,
  stalled: (name: string) => `${name}’s microphone paused; Evani.Link is reconnecting.`,
  readOnly: 'This PC’s Evani.Link didn’t let Evani.App listen (it needs Evani.App’s full access). Restart Evani.Link from its switch, then try again.',
  failed: (why: string) => `Couldn’t listen: ${why}`
}

export class MicListener {
  private d: MicDeps
  private source: { id: string; name: string } | null = null
  private req: { close(): void } | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private line = ''
  private gen = 0
  private captureTries = 0 // "my microphone stopped" asked again since sound last ran a while
  private lastTryAt = 0

  constructor(deps: MicDeps) {
    this.d = deps
  }

  view(): MicView {
    return { listening: !!this.source, from: this.source?.name ?? '', line: this.line }
  }

  // The owner's Listen click (the flow checks Allow peripherals is on and the PC lends its microphone first).
  start(id: string, name: string): boolean {
    const pc = String(id ?? '').toLowerCase()
    if (!PC_ID.test(pc)) return false
    if (this.source?.id === pc) return true
    this.stop('', true)
    this.source = { id: pc, name: String(name || 'Your other PC') }
    this.captureTries = 0
    this.line = micLine.listening(this.source.name)
    this.d.play({ kind: 'start', rate: MIC_RATE, from: this.source.name })
    void this.open(++this.gen)
    this.d.changed()
    return true
  }

  // Off: at once. The request is closed first, then the window stops playing. why: a plain line ('' for none).
  stop(why = '', quiet = false): void {
    const was = !!this.source || !!this.req
    this.gen++
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const r = this.req
    this.req = null
    r?.close()
    this.source = null
    if (!was) return
    this.line = why
    this.d.play({ kind: 'stop', why })
    if (!quiet) this.d.changed()
  }

  // The other PC said its microphone stopped: asks again after a short pause, quietly (the paused line, silence in the
  // window), unless that was already tried MIC_CAPTURE_RETRIES times since sound last ran a while. False: it wasn't.
  private askAgain(name: string, message: string): boolean {
    const now = (this.d.now ?? Date.now)()
    if (this.captureTries > 0 && now - this.lastTryAt >= MIC_CAPTURE_RETRY_RESET_MS) this.captureTries = 0
    if (this.captureTries >= MIC_CAPTURE_RETRIES) return false
    this.captureTries++
    this.lastTryAt = now
    this.d.log(`[evani-link] mic: ${name}’s microphone stopped (${message}); asking again (${this.captureTries} of ${MIC_CAPTURE_RETRIES})`)
    // This request is done (the old one's later words are not heard), and a new one is asked for after the pause.
    const gen = ++this.gen
    const r = this.req
    this.req = null
    r?.close()
    this.d.play({ kind: 'silence' })
    if (this.line !== micLine.stalled(name)) {
      this.line = micLine.stalled(name)
      this.d.changed()
    }
    this.timer = setTimeout(() => void this.open(gen), this.d.retryMs ?? 1000)
    return true
  }

  private async open(gen: number): Promise<void> {
    this.timer = null
    const src = this.source
    if (!src || gen !== this.gen) return
    const api = await Promise.resolve(this.d.api()).catch(() => null)
    if (!this.source || gen !== this.gen) return // stopped while this PC's agent was checked
    if (!api) return this.stop(micLine.failed('this PC’s Evani.Link isn’t answering.'))
    const reader = new MicRecordReader()
    let started = false
    this.req = api.stream(
      `/v1/mic/sources/${src.id}/stream`,
      (chunk) => {
        if (gen !== this.gen) return
        let recs: MicRecord[]
        try {
          recs = reader.push(chunk)
        } catch (e) {
          return this.stop(micLine.failed((e as Error).message))
        }
        for (const r of recs) {
          if (gen !== this.gen) return
          if (r.type === 'sound') {
            started = true
            this.d.play({ kind: 'pcm', lost: r.lost, pcm: new Uint8Array(r.pcm.buffer, r.pcm.byteOffset, r.pcm.byteLength) })
            // Sound again after asking again: the working line comes back by itself.
            if (this.line === micLine.stalled(src.name)) {
              this.line = micLine.listening(src.name)
              this.d.log(`[evani-link] mic: ${src.name}’s microphone is back`)
              this.d.changed()
            }
          } else if (r.msg?.type === 'started') {
            if (r.msg.codec !== undefined && r.msg.codec !== 'pcm_s16le') return this.stop(micLine.failed('Evani.Link sent sound in a form this Evani.App can’t play.'))
            started = true
            this.d.log('[evani-link] mic: listening')
          } else if (r.msg?.type === 'stalled') {
            this.d.play({ kind: 'silence' })
            if (this.line !== micLine.stalled(src.name)) (this.line = micLine.stalled(src.name)), this.d.changed()
          } else if (r.msg?.type === 'resumed') {
            this.line = micLine.listening(src.name)
            this.d.changed()
          } else if (r.msg?.type === 'ended') {
            const reason = String(r.msg.reason ?? '')
            const message = String(r.msg.message ?? '')
            this.d.log(`[evani-link] mic: ended (${reason})`)
            if (reason === 'capture_failed' && this.askAgain(src.name, message)) return
            return this.stop(message || `${src.name} stopped sharing its microphone.`)
          }
        }
      },
      (err: LinkApiError | null) => {
        if (gen !== this.gen) return
        this.req = null
        if (err?.status === 409 && err.code === 'link_not_ready') {
          this.timer = setTimeout(() => void this.open(gen), err.retryAfterMs ?? this.d.retryMs ?? 1000)
          return
        }
        if (err?.status === 403) return this.stop(micLine.readOnly)
        if (err) return this.stop(micLine.failed(err.message || 'Evani.Link refused it.'))
        // The stream closed without "ended": a blip after it had started is asked again once; before it, said.
        if (started) this.timer = setTimeout(() => void this.open(gen), this.d.retryMs ?? 1000)
        else this.stop(micLine.failed('Evani.Link closed it.'))
      }
    )
  }
}
