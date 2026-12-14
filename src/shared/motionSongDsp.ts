// Evani.motion Audio's effect kernels: each written once as a small streaming class, run sample
// by sample inside the song engine's fixed 128-sample blocks (shared/motionSongEngine.ts), so the
// export's offline render and the live decks make the same samples. Deterministic: only + - * /,
// the tables and exp2 from motionSongMath.ts, and seeded randomness.
//   Svf            state-variable filter (topology-preserving), stable under fast sweeps
//   DjFilter       one knob: -1 low-pass closed .. 0 open .. +1 high-pass, with resonance
//   Echo           tempo-synced stereo delay, ping-pong, a low-pass in the feedback loop
//   Reverb         seeded sparse early reflections (a seeded-noise impulse response) into an
//                  8-line feedback delay network with damping
//   PitchShifter   key shift without a tempo change: two crossfaded taps on a moving delay
//   DeckFx         beat-repeat (stutter), vinyl brake and scratch from a ring of the deck's audio
//   stretchGrain   tempo and pitch moved separately for loops (overlapping windowed grains)
// The approaches are textbook (Zavalishin's TPT filter, Jot's FDN, granular overlap-add, the
// web.dev scheduling article's ideas); no outside code is copied.
// Pure: no DOM, no Node. tests/motionSong.test.mjs.

import { exp2, makeRng, onePole, sinT, tanPi, cosT } from './motionSongMath'

// ---- filters ----

export class Svf {
  private ic1 = 0
  private ic2 = 0
  private g = 0
  private k = 1
  private a1 = 0
  private a2 = 0
  private a3 = 0
  lp = 0
  bp = 0
  hp = 0
  set(cutoff: number, q: number, sr: number): void {
    const fc = Math.min(sr * 0.49, Math.max(10, cutoff))
    this.g = tanPi(fc / sr)
    this.k = 1 / Math.max(0.3, q)
    this.a1 = 1 / (1 + this.g * (this.g + this.k))
    this.a2 = this.g * this.a1
    this.a3 = this.g * this.a2
  }
  run(x: number): void {
    const v3 = x - this.ic2
    const v1 = this.a1 * this.ic1 + this.a2 * v3
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3
    this.ic1 = 2 * v1 - this.ic1
    this.ic2 = 2 * v2 - this.ic2
    this.lp = v2
    this.bp = v1
    this.hp = x - this.k * v1 - v2
  }
}

export class OnePoleLp {
  private z = 0
  private a = 0
  set(cutoff: number, sr: number): void {
    this.a = 1 - exp2((-6.283185307179586 * Math.min(cutoff, sr * 0.45)) / sr * 1.4426950408889634)
  }
  run(x: number): number {
    this.z += this.a * (x - this.z)
    return this.z
  }
}

// The DJ filter's knob as a cutoff: below 0 a low-pass falls from 20 kHz to about 78 Hz, above 0 a
// high-pass rises from 20 Hz to about 7.8 kHz (equal steps in octaves).
export const djCutoff = (v: number): number => (v < 0 ? 20000 * exp2(v * 8) : 20 * exp2(v * 8.6))
export const resQ = (res: number): number => 0.6 + res * 7.4

export class DjFilter {
  private l = new Svf()
  private r = new Svf()
  private knob = 0
  private res = 0.2
  private sr: number
  constructor(sr: number) {
    this.sr = sr
    this.set(0, 0.2)
  }
  set(knob: number, res: number): void {
    this.knob = knob
    this.res = res
    const q = resQ(res)
    this.l.set(djCutoff(knob), q, this.sr)
    this.r.set(djCutoff(knob), q, this.sr)
  }
  get value(): number {
    return this.knob
  }
  get resonance(): number {
    return this.res
  }
  // In place over [from, to). Near the middle of the knob the filter fades out to dry, so passing
  // through 0 (low-pass to high-pass) never clicks.
  run(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const v = this.knob
    const wet = Math.min(1, Math.abs(v) / 0.05)
    const hp = v > 0
    for (let i = from; i < to; i++) {
      this.l.run(L[i])
      this.r.run(R[i])
      if (wet > 0) {
        L[i] = L[i] * (1 - wet) + (hp ? this.l.hp : this.l.lp) * wet
        R[i] = R[i] * (1 - wet) + (hp ? this.r.hp : this.r.lp) * wet
      }
    }
  }
}

// ---- echo ----

export class Echo {
  private bl: Float32Array
  private br: Float32Array
  private w = 0
  private d: number
  private lpL = new OnePoleLp()
  private lpR = new OnePoleLp()
  feedback: number
  pingpong: boolean
  constructor(sr: number, delaySamples: number, feedback: number, tone: number, pingpong: boolean) {
    this.d = Math.max(1, Math.min(Math.round(delaySamples), sr * 8))
    this.bl = new Float32Array(this.d)
    this.br = new Float32Array(this.d)
    this.feedback = feedback
    this.pingpong = pingpong
    const fc = 1000 * exp2(tone * 3.6) // 1 kHz .. 12 kHz
    this.lpL.set(fc, sr)
    this.lpR.set(fc, sr)
  }
  // Adds the echo of (inL, inR) into (outL, outR) over [from, to), times wet.
  run(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number, wet: number): void {
    const fb = this.feedback
    for (let i = from; i < to; i++) {
      const yl = this.bl[this.w]
      const yr = this.br[this.w]
      if (this.pingpong) {
        this.bl[this.w] = this.lpL.run((inL[i] + inR[i]) * 0.5 + yr * fb)
        this.br[this.w] = this.lpR.run(yl * fb)
      } else {
        this.bl[this.w] = this.lpL.run(inL[i] + yl * fb)
        this.br[this.w] = this.lpR.run(inR[i] + yr * fb)
      }
      if (++this.w === this.d) this.w = 0
      outL[i] += yl * wet
      outR[i] += yr * wet
    }
  }
}

// ---- reverb ----

const FDN_BASE = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617]
export class Reverb {
  private lines: Float32Array[]
  private pos: Int32Array
  private gains: Float64Array
  private damp: Float64Array
  private dampA: number
  private pre: Float32Array
  private preW = 0
  private erL: { at: number; g: number }[]
  private erR: { at: number; g: number }[]
  private erBuf: Float32Array
  private erW = 0
  private y = new Float64Array(8)
  constructor(sr: number, size: number, damp: number, seed: number) {
    const scale = (0.45 + size * 0.9) * (sr / 44100)
    const t60 = 0.35 + size * size * 5 // seconds
    this.lines = FDN_BASE.map((n) => new Float32Array(Math.max(8, Math.round(n * scale))))
    this.pos = new Int32Array(8)
    this.gains = Float64Array.from(this.lines, (l) => exp2((-3 * 3.321928094887362 * l.length) / (t60 * sr)))
    this.damp = new Float64Array(8)
    this.dampA = 0.05 + (1 - damp) * 0.9 // one-pole low-pass in each line: 1 = no damping
    this.pre = new Float32Array(Math.max(1, Math.round(0.018 * sr)))
    // Early reflections: 14 seeded taps per side between 6 and 85 ms, falling off with time.
    const rng = makeRng(seed ^ 0x5eed)
    const taps = () =>
      Array.from({ length: 14 }, (_, k) => {
        const at = Math.round((0.006 + 0.079 * ((k + rng.next()) / 14)) * sr)
        return { at, g: (rng.next() < 0.5 ? -1 : 1) * (0.55 - 0.03 * k) * (0.6 + 0.4 * rng.next()) }
      })
    this.erL = taps()
    this.erR = taps()
    this.erBuf = new Float32Array(Math.round(0.09 * sr) + 1)
  }
  // Adds the reverb of (inL, inR) into (outL, outR) over [from, to), times wet.
  run(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array, from: number, to: number, wet: number): void {
    const n = this.erBuf.length
    const y = this.y
    for (let i = from; i < to; i++) {
      const x = (inL[i] + inR[i]) * 0.5
      // pre-delay, then early reflections from the same delayed input
      const xp = this.pre[this.preW]
      this.pre[this.preW] = x
      if (++this.preW === this.pre.length) this.preW = 0
      this.erBuf[this.erW] = xp
      let el = 0
      let er = 0
      for (let k = 0; k < 14; k++) {
        let a = this.erW - this.erL[k].at
        if (a < 0) a += n
        el += this.erBuf[a] * this.erL[k].g
        let b = this.erW - this.erR[k].at
        if (b < 0) b += n
        er += this.erBuf[b] * this.erR[k].g
      }
      if (++this.erW === n) this.erW = 0
      // the network: read, damp, Householder mix, feed back with the input
      let sum = 0
      for (let c = 0; c < 8; c++) {
        const v = this.lines[c][this.pos[c]]
        this.damp[c] += this.dampA * (v - this.damp[c])
        y[c] = this.damp[c] * this.gains[c]
        sum += y[c]
      }
      const h = sum * 0.25
      const inj = (xp + (el + er) * 0.25) * 0.35
      let l = 0
      let r = 0
      for (let c = 0; c < 8; c++) {
        const line = this.lines[c]
        line[this.pos[c]] = y[c] - h + (c & 1 ? -inj : inj)
        if (++this.pos[c] === line.length) this.pos[c] = 0
        if (c & 1) r += y[c]
        else l += y[c]
      }
      outL[i] += (l * 0.35 + el * 0.3) * wet
      outR[i] += (r * 0.35 + er * 0.3) * wet
    }
  }
}

// ---- key shift ----

// Pitch without tempo: a delay line read by two taps half a window apart whose delays sweep at the
// rate the ratio needs; each tap fades in and out on a sin^2 window (the two always sum to 1).
export class PitchShifter {
  private buf: Float32Array
  private w = 0
  private phase = 0
  private win: number
  private size: number
  constructor(sr: number, windowSeconds = 0.03) {
    this.win = Math.max(64, Math.round(windowSeconds * sr))
    this.size = 1
    while (this.size < this.win * 2 + 8) this.size <<= 1
    this.buf = new Float32Array(this.size)
  }
  reset(): void {
    this.buf.fill(0)
    this.phase = 0
  }
  // One sample in, the shifted sample out; ratio = 2^(semitones / 12).
  run(x: number, ratio: number): number {
    const mask = this.size - 1
    this.buf[this.w] = x
    const W = this.win
    this.phase += (1 - ratio) / W
    this.phase -= Math.floor(this.phase)
    let out = 0
    for (let k = 0; k < 2; k++) {
      let ph = this.phase + k * 0.5
      if (ph >= 1) ph -= 1
      const d = 2 + ph * W
      const rp = this.w - d
      const i0 = Math.floor(rp)
      const f = rp - i0
      const a = this.buf[i0 & mask]
      const b = this.buf[(i0 + 1) & mask]
      const s = sinT(ph * 0.5)
      out += (a + (b - a) * f) * s * s
    }
    this.w = (this.w + 1) & mask
    return out
  }
}

// ---- deck moves: stutter, brake, scratch ----

export type DeckMode = 'play' | 'stutter' | 'brake' | 'scratch'
const XFADE = 240 // samples of crossfade between modes (5 ms at 48 kHz)

export class DeckFx {
  private rl: Float32Array
  private rr: Float32Array
  private size: number
  private w = 0 // where the next live sample goes (counts up forever; wrapped on use)
  private mode: DeckMode = 'play'
  private t0 = 0 // the write count when the mode began
  private len = 1 // stutter slice, brake length or scratch arc, in samples
  private rate = 2 // scratch: moves per beat
  private beat: number
  private p = 0 // brake: the read head
  private v = 1 // brake: speed
  private fade = 0 // samples left of the crossfade from the old output
  private lastL = 0
  private lastR = 0
  private fromL = 0
  private fromR = 0
  constructor(sr: number, beatSamples: number) {
    this.size = 1
    while (this.size < sr * 8) this.size <<= 1
    this.rl = new Float32Array(this.size)
    this.rr = new Float32Array(this.size)
    this.beat = beatSamples
  }
  get current(): DeckMode {
    return this.mode
  }
  // Start or stop a move (stop: mode 'play'). len: the slice, brake time or arc, in samples.
  set(mode: DeckMode, len = 0, rate = 2): void {
    if (mode === this.mode && mode !== 'stutter') return
    if (mode === 'stutter' && this.mode === 'stutter' && Math.round(len) === this.len) return
    this.fromL = this.lastL
    this.fromR = this.lastR
    this.fade = XFADE
    this.mode = mode
    this.t0 = this.w
    this.len = Math.max(32, Math.round(len))
    this.rate = rate
    this.p = this.w
    this.v = 1
  }
  private read(ring: Float32Array, pos: number): number {
    const mask = this.size - 1
    const i0 = Math.floor(pos)
    const f = pos - i0
    const a = ring[i0 & mask]
    const b = ring[(i0 + 1) & mask]
    return a + (b - a) * f
  }
  run(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const mask = this.size - 1
    for (let i = from; i < to; i++) {
      const wi = this.w & mask
      this.rl[wi] = L[i]
      this.rr[wi] = R[i]
      let ol = L[i]
      let or = R[i]
      const age = this.w - this.t0
      if (this.mode === 'stutter') {
        const k = age % this.len
        const at = this.t0 + k
        ol = this.rl[at & mask]
        or = this.rr[at & mask]
        // a short dip at each repeat's edges so the loop point never clicks
        const edge = Math.min(k, this.len - 1 - k)
        if (age >= this.len && edge < 96) {
          const g = edge / 96
          ol *= g
          or *= g
        }
      } else if (this.mode === 'brake') {
        // the platter slows to a stop over len samples (speed falls on a curve), then stays silent
        const u = Math.min(1, age / this.len)
        this.v = (1 - u) * (1 - u)
        this.p += this.v
        if (this.v <= 0) {
          ol = 0
          or = 0
        } else {
          ol = this.read(this.rl, this.p) * (0.4 + 0.6 * this.v)
          or = this.read(this.rr, this.p) * (0.4 + 0.6 * this.v)
        }
      } else if (this.mode === 'scratch') {
        // the record pushed back and forth over the last `len` samples before the hand went down
        const ph = (age / this.beat) * this.rate
        const pos = this.t0 - this.len * 0.5 * (1 - cosT(ph))
        ol = this.read(this.rl, pos)
        or = this.read(this.rr, pos)
      }
      if (this.fade > 0) {
        const g = this.fade / XFADE
        ol = ol * (1 - g) + this.fromL * g
        or = or * (1 - g) + this.fromR * g
        this.fade--
      }
      this.lastL = ol
      this.lastR = or
      L[i] = ol
      R[i] = or
      this.w++
    }
  }
}

// ---- loops: tempo and pitch moved separately ----

// One windowed grain of a looping recording added into `out` over [from, to): the grain began at
// output sample `g0`, `G` samples long, reading the source from `src0` at `pitch` samples per
// sample (the source wraps at its end). Grains every G/4 samples, each anchored where the tempo
// says, sum to an even level (Hann at 4x overlap sums to 2, hence the 0.5).
export function stretchGrain(src: Float32Array, src0: number, pitch: number, G: number, g0: number, out: Float32Array, outOffset: number, from: number, to: number, gain: number): void {
  const n = src.length
  if (!n) return
  for (let i = from; i < to; i++) {
    const j = outOffset + i - g0
    if (j < 0 || j >= G) continue
    const w = sinT(j / G / 2)
    let pos = src0 + j * pitch
    if (pos < 0) continue // before the recording starts: silence, never its end
    pos -= Math.floor(pos / n) * n
    const i0 = Math.floor(pos)
    const f = pos - i0
    const a = src[i0]
    const b = src[i0 + 1 < n ? i0 + 1 : 0]
    out[i] += (a + (b - a) * f) * w * w * gain * 0.5
  }
}

// ---- crossfader and pan ----

// The crossfader's two gains at position x (0 = deck A only, 1 = deck B only).
export function xfadeGains(x: number, curve: 'power' | 'cut' | 'linear'): [number, number] {
  const c = Math.min(1, Math.max(0, x))
  if (curve === 'linear') return [1 - c, c]
  if (curve === 'cut') return [c < 0.96 ? 1 : (1 - c) / 0.04, c > 0.04 ? 1 : c / 0.04]
  return [cosT(c / 4), sinT(c / 4)]
}
// Equal-power pan, unity in the middle.
export function panGains(pan: number): [number, number] {
  const p = (Math.min(1, Math.max(-1, pan)) + 1) / 8
  return [cosT(p) * 1.4142135623730951, sinT(p) * 1.4142135623730951]
}

export { onePole }
