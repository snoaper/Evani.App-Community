// Runs on the audio thread: takes the microphone, turns it into 16 kHz mono,
// and posts 100 ms chunks straight to the speech worker (through a port, so
// audio never passes through the page). It also reports a level ~10 times a
// second for the listening indicator. Loaded with audioWorklet.addModule.
//
// The gate (src/shared/micStart.ts): closed, the microphone stands by. Nothing is
// sent anywhere and no level is reported; only the last second is kept here, in a
// ring that is overwritten all the time. Opening it ({type:'gate', live:true,
// session, preRoll}) sends the ring's newest `preRoll` samples (the sound since the
// press, never before it) and then everything live, each chunk tagged with the
// session, and tells the page once when the first live sound frame has arrived
// ({type:'live', session}). Closing it empties the ring.

declare const sampleRate: number
declare const AudioWorkletProcessor: { new (): { port: MessagePort } }
declare function registerProcessor(name: string, processor: unknown): void

const TARGET_RATE = 16000
const CHUNK = 1600 // 100 ms
const RING = TARGET_RATE // 1 s (PRE_ROLL_MAX_MS)

export interface AudioChunk {
  s: number // the gate session it belongs to
  d: Float32Array
}

function hasSound(input: Float32Array): boolean {
  for (let i = 0; i < input.length; i++) if (input[i] !== 0) return true
  return false
}

class CaptureProcessor extends AudioWorkletProcessor {
  private out: MessagePort | null = null
  private chunk = new Float32Array(CHUNK)
  private filled = 0
  // Resampling by averaging (when the device doesn't run at 16 kHz).
  private ratio = sampleRate / TARGET_RATE
  private acc = 0
  private count = 0
  private pos = 0
  private levelSum = 0
  private levelCount = 0
  // The gate, and the standby ring (memory only).
  private live = false
  private session = 0
  private announce = false // tell the page at the next sound frame
  private silent = 0
  private delivered = false // the device has handed over real sound since this stream opened
  private ring = new Float32Array(RING)
  private ringAt = 0 // next write
  private ringFill = 0

  constructor() {
    super()
    this.port.onmessage = (e: MessageEvent) => {
      const m = e.data
      if (m?.type === 'port') this.out = m.port as MessagePort
      else if (m?.type === 'gate') this.gate(!!m.live, Number(m.session) || 0, Number(m.preRoll) || 0)
    }
  }

  private gate(live: boolean, session: number, preRoll: number): void {
    if (!live) {
      this.live = false
      this.dropRing()
      this.filled = 0
      return
    }
    if (this.live && session === this.session) return
    // Already live (EVANI AI listening) and a new session (a dictation): what was gathered so far
    // goes out under the old session, so the dictation gets only what comes after its press.
    if (this.live && this.filled > 0) {
      const part = this.chunk.slice(0, this.filled)
      const c: AudioChunk = { s: this.session, d: part }
      this.out?.postMessage(c, [part.buffer])
    }
    this.live = true
    this.session = session
    this.filled = 0
    this.announce = true
    // The sound since the press, from the ring (oldest first), then live.
    const n = Math.min(Math.max(0, Math.floor(preRoll)), this.ringFill)
    let at = (this.ringAt - n + RING) % RING
    for (let i = 0; i < n; i++) {
      this.emit(this.ring[at])
      at = (at + 1) % RING
    }
    this.dropRing()
  }

  private dropRing(): void {
    this.ring.fill(0)
    this.ringAt = 0
    this.ringFill = 0
  }

  private emit(sample: number): void {
    if (!this.live) {
      this.ring[this.ringAt] = sample
      this.ringAt = (this.ringAt + 1) % RING
      if (this.ringFill < RING) this.ringFill++
      return
    }
    this.chunk[this.filled++] = sample
    this.levelSum += sample * sample
    this.levelCount++
    if (this.filled === CHUNK) {
      const c: AudioChunk = { s: this.session, d: this.chunk }
      this.out?.postMessage(c, [this.chunk.buffer])
      this.chunk = new Float32Array(CHUNK)
      this.filled = 0
      this.port.postMessage({ type: 'level', rms: Math.sqrt(this.levelSum / this.levelCount) })
      this.levelSum = 0
      this.levelCount = 0
    }
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0]
    if (!input) return true
    // Live once the device is delivering: a source can hand over silence before the device's first
    // data, so on a fresh stream exact zeros count only after ~200 ms of them (a hardware-muted mic
    // is live too). A stream that has delivered sound before (standing by) is live at once.
    if (!this.delivered && hasSound(input)) this.delivered = true
    if (this.live && this.announce && (this.delivered || this.silent++ >= 25)) {
      this.announce = false
      this.silent = 0
      this.port.postMessage({ type: 'live', session: this.session })
    }
    if (this.ratio === 1) {
      for (let i = 0; i < input.length; i++) this.emit(input[i])
    } else {
      for (let i = 0; i < input.length; i++) {
        this.acc += input[i]
        this.count++
        this.pos += 1
        if (this.pos >= this.ratio) {
          this.emit(this.acc / this.count)
          this.acc = 0
          this.count = 0
          this.pos -= this.ratio
        }
      }
    }
    return true
  }
}

registerProcessor('vibedeck-capture', CaptureProcessor)
