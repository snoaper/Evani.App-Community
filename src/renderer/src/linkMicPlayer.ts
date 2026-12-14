// Plays the other PC's microphone in Evani.App (Evani.Link 0.6.4; the main process listens: src/main/linkMicCore.ts). Each
// message is 20 ms of signed 16-bit mono sound at 48 kHz. They are scheduled back to back a little ahead (LEAD_S) so a
// late one doesn't click; a gap, a "sound was lost" mark or a pause starts the buffer again. "stop" stops every sound at
// once and closes the audio output. Nothing is recorded or kept.
//
// The scheduling is plain logic over an AudioContext-like object (tests/linkMic.test.mjs drives it with a stand-in, so a
// test never plays anything out of the speakers).

export type MicPlayMsg = { kind: 'start'; rate: number; from: string } | { kind: 'pcm'; lost: boolean; pcm: Uint8Array } | { kind: 'silence' } | { kind: 'stop'; why: string }

export const LEAD_S = 0.06 // how far ahead sound is scheduled (three frames)
export const MAX_AHEAD_S = 0.3 // more than this queued (a burst after a stall): start again from now

interface Ctx {
  currentTime: number
  destination: unknown
  createBuffer(channels: number, length: number, rate: number): { getChannelData(ch: number): Float32Array }
  createBufferSource(): { buffer: unknown; connect(d: unknown): void; start(when: number): void; stop(): void; onended: (() => void) | null }
  close(): Promise<void>
}

export function pcmToFloat(pcm: Uint8Array): Float32Array {
  const n = pcm.byteLength >> 1
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768
  return out
}

export class MicPlayer {
  private ctx: Ctx | null = null
  private rate = 48_000
  private next = 0
  private live = new Set<{ stop(): void }>()
  private makeCtx: (rate: number) => Ctx

  constructor(makeCtx: (rate: number) => Ctx) {
    this.makeCtx = makeCtx
  }

  playing(): boolean {
    return !!this.ctx
  }

  queued(): number {
    return this.live.size
  }

  take(m: MicPlayMsg): void {
    if (!m || typeof m !== 'object') return
    if (m.kind === 'stop') return this.stop()
    if (m.kind === 'start') {
      this.stop()
      this.rate = Number(m.rate) > 0 ? Number(m.rate) : 48_000
      this.ctx = this.makeCtx(this.rate)
      this.next = 0
      return
    }
    if (!this.ctx) return
    if (m.kind === 'silence') {
      this.next = 0 // a pause: start the buffer again when sound comes back
      return
    }
    if (m.kind === 'pcm') {
      const samples = pcmToFloat(m.pcm)
      if (!samples.length) return
      const ctx = this.ctx
      const now = ctx.currentTime
      if (m.lost || this.next < now + 0.005 || this.next > now + MAX_AHEAD_S) this.next = now + LEAD_S
      const buf = ctx.createBuffer(1, samples.length, this.rate)
      buf.getChannelData(0).set(samples)
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.connect(ctx.destination)
      this.live.add(src)
      src.onended = () => this.live.delete(src)
      src.start(this.next)
      this.next += samples.length / this.rate
    }
  }

  // Off: every scheduled sound stops now and the output closes.
  stop(): void {
    for (const s of this.live) {
      try {
        s.stop()
      } catch {}
    }
    this.live.clear()
    const c = this.ctx
    this.ctx = null
    this.next = 0
    if (c) void c.close().catch(() => {})
  }
}

// The window's one player, fed by the main process (preload onLinkMic). Started once by the app.
let started = false
export function startLinkMicPlayer(api: { onLinkMic?: (cb: (m: MicPlayMsg) => void) => () => void } | undefined): void {
  if (started || !api?.onLinkMic || typeof AudioContext === 'undefined') return
  started = true
  const player = new MicPlayer((rate) => new AudioContext({ sampleRate: rate, latencyHint: 'interactive' }) as unknown as Ctx)
  api.onLinkMic((m) => player.take(m))
}
