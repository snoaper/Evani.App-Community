// Evani.motion Audio's instruments: one voice per sounding note, rendered into a track's block by
// the song engine (shared/motionSongEngine.ts). Every family the brief names:
//   drums    a drum machine (808, 909, house, lofi, trap kits made here; "acoustic" plays the pack)
//   bass     a mono bass with glide (acid, sub, reese, pluck, fm, finger)
//   synth    leads and pads: band-limited oscillators, unison, ADSR, a resonant filter with its own
//            envelope, vibrato (lead-saw ... bell)
//   keys     electric piano (FM), drawbar organ, additive piano, clav
//   pluck    plucked strings (Karplus-Strong with a seeded pick): guitar, harp, pizzicato, koto, nylon
//   sampler  multi-sampled acoustic instruments from recordings (the CC0 pack, or the motion's own)
//   loop     a recorded loop, time-stretched to the song's tempo with its pitch moved on its own
// Deterministic: seeded noise per note (from the track's seed and the note's place), tables and
// exp2 instead of Math.exp/pow. Pure: no DOM, no Node. tests/motionSong.test.mjs.

import { exp2, log2, makeRng, mtof, onePole, semis, sinT, softClip, type Rng } from './motionSongMath'
import { Svf, stretchGrain } from './motionSongDsp'
import type { SongInstrument, Wave } from './motionSong'

export interface Voice {
  m: number
  done: boolean
  // Note-off now (the gate also ends it by itself after `gate` samples).
  release(): void
  // Adds into (L, R) over [from, to).
  render(L: Float32Array, R: Float32Array, from: number, to: number): void
  // Mono instruments: slide to a new note instead of starting another voice.
  legato?(m: number, v: number, gate: number): void
}

export interface VoiceCtx {
  sr: number
  spb: number // samples per beat
  bpm: number
  samples: Map<string, Float32Array> // recordings at the engine's rate, mono
}

// ---- envelopes ----

class Env {
  private stage = 0 // 0 attack, 1 decay/sustain, 2 release, 3 done
  value = 0
  private aInc: number
  private dK: number
  private sus: number
  private rK: number
  constructor(sr: number, a: number, d: number, s: number, r: number) {
    this.aInc = a > 0 ? 1 / (a * sr) : 1
    this.dK = onePole(Math.max(0.001, d) / 3, sr)
    this.sus = s
    this.rK = onePole(Math.max(0.002, r) / 4, sr)
  }
  next(): number {
    switch (this.stage) {
      case 0:
        this.value += this.aInc
        if (this.value >= 1) {
          this.value = 1
          this.stage = 1
        }
        break
      case 1:
        this.value = this.sus + (this.value - this.sus) * this.dK
        break
      case 2:
        this.value *= this.rK
        if (this.value < 1e-4) {
          this.value = 0
          this.stage = 3
        }
        break
    }
    return this.value
  }
  off(): void {
    if (this.stage < 2) this.stage = 2
  }
  get done(): boolean {
    return this.stage === 3
  }
  get releasing(): boolean {
    return this.stage >= 2
  }
}

// A decaying multiplier: x(t) = exp(-t / tau), one multiply a sample.
class Decay {
  value: number
  private k: number
  constructor(sr: number, tau: number, start = 1) {
    this.k = onePole(Math.max(1e-4, tau), sr)
    this.value = start
  }
  next(): number {
    const v = this.value
    this.value *= this.k
    return v
  }
}

// ---- oscillators ----

function blep(t: number, dt: number): number {
  if (t < dt) {
    t /= dt
    return t + t - t * t - 1
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt
    return t * t + t + t + 1
  }
  return 0
}
function osc(wave: Wave | 'sine', ph: number, dt: number): number {
  switch (wave) {
    case 'sine':
      return sinT(ph)
    case 'tri':
      return 1 - 4 * Math.abs(ph - 0.5)
    case 'square': {
      let p2 = ph + 0.5
      if (p2 >= 1) p2 -= 1
      return (ph < 0.5 ? 1 : -1) + blep(ph, dt) - blep(p2, dt)
    }
    default:
      return 2 * ph - 1 - blep(ph, dt)
  }
}

// ---- the subtractive voice (bass, synth, clav, organ-less keys) ----

interface SynthPatch {
  waves: { wave: Wave | 'sine'; level: number; oct: number }[]
  voices: number
  detune: number // semitones between the outer unison voices
  a: number
  d: number
  s: number
  r: number
  cutoff: number
  res: number
  env: number // Hz added at the top of the filter envelope (times velocity)
  fd: number // filter envelope decay, seconds
  vib: number // vibrato depth, semitones
  vibRate: number
  vibDelay: number
  gain: number
  fm?: { ratio: number; index: number; decay: number; ratio2?: number; index2?: number; decay2?: number }
}

const P = (o: Partial<SynthPatch>): SynthPatch => ({ waves: [{ wave: 'saw', level: 1, oct: 0 }], voices: 1, detune: 0, a: 0.005, d: 0.3, s: 0.7, r: 0.15, cutoff: 3000, res: 0.2, env: 0, fd: 0.3, vib: 0, vibRate: 5.5, vibDelay: 0.25, gain: 0.25, ...o })

const SYNTHS: Record<string, SynthPatch> = {
  'lead-saw': P({ voices: 2, detune: 0.1, cutoff: 2200, env: 2600, fd: 0.35, res: 0.25, vib: 0.12, gain: 0.28 }),
  'lead-square': P({ waves: [{ wave: 'square', level: 1, oct: 0 }], cutoff: 2600, env: 2000, fd: 0.25, a: 0.004, d: 0.2, s: 0.6, r: 0.1, vib: 0.08, gain: 0.252 }),
  supersaw: P({ waves: [{ wave: 'saw', level: 1, oct: 0 }], voices: 7, detune: 0.32, a: 0.01, d: 0.4, s: 0.8, r: 0.3, cutoff: 5200, res: 0.1, gain: 0.154 }),
  'lead-soft': P({ waves: [{ wave: 'sine', level: 1, oct: 0 }, { wave: 'tri', level: 0.4, oct: 1 }], a: 0.03, d: 0.3, s: 0.8, r: 0.4, cutoff: 4000, res: 0.1, vib: 0.1, gain: 0.325 }),
  'pad-warm': P({ voices: 3, detune: 0.18, a: 0.6, d: 1, s: 0.8, r: 1.2, cutoff: 1300, env: 500, fd: 1.2, res: 0.1, gain: 0.22 }),
  'pad-glass': P({ waves: [{ wave: 'square', level: 0.7, oct: 0 }, { wave: 'sine', level: 0.5, oct: 1 }], voices: 2, detune: 0.08, a: 0.12, d: 1.2, s: 0.6, r: 1.5, cutoff: 3600, res: 0.2, gain: 0.22 }),
  'pad-dark': P({ waves: [{ wave: 'saw', level: 1, oct: 0 }, { wave: 'saw', level: 0.6, oct: -1 }], voices: 3, detune: 0.14, a: 1, d: 1, s: 0.9, r: 1.5, cutoff: 650, res: 0.25, gain: 0.22 }),
  strings: P({ voices: 4, detune: 0.12, a: 0.28, d: 0.5, s: 0.85, r: 0.6, cutoff: 2600, res: 0.1, vib: 0.07, vibRate: 5, vibDelay: 0.3, gain: 0.198 }),
  brass: P({ voices: 2, detune: 0.06, a: 0.06, d: 0.3, s: 0.7, r: 0.2, cutoff: 800, env: 2800, fd: 0.25, res: 0.15, gain: 0.224 }),
  bell: P({ waves: [{ wave: 'sine', level: 1, oct: 0 }], a: 0.001, d: 2.6, s: 0, r: 1, cutoff: 12000, gain: 0.264, fm: { ratio: 3.5, index: 2.2, decay: 0.9 } }),
  // bass (mono, glide)
  acid: P({ cutoff: 240, env: 3200, fd: 0.18, res: 0.86, a: 0.002, d: 0.3, s: 0.6, r: 0.05, gain: 0.6 }),
  sub: P({ waves: [{ wave: 'sine', level: 1, oct: 0 }, { wave: 'tri', level: 0.12, oct: 0 }], cutoff: 900, a: 0.005, d: 0.2, s: 1, r: 0.08, gain: 0.84 }),
  reese: P({ voices: 2, detune: 0.3, cutoff: 950, res: 0.3, a: 0.01, d: 0.3, s: 0.9, r: 0.12, gain: 0.52 }),
  pluck: P({ waves: [{ wave: 'saw', level: 0.7, oct: 0 }, { wave: 'square', level: 0.4, oct: 0 }], cutoff: 380, env: 2600, fd: 0.12, res: 0.3, a: 0.002, d: 0.25, s: 0, r: 0.1, gain: 0.576 }),
  fm: P({ waves: [{ wave: 'sine', level: 1, oct: 0 }], cutoff: 6000, a: 0.002, d: 0.4, s: 0.5, r: 0.08, gain: 0.608, fm: { ratio: 1, index: 2.6, decay: 0.12 } }),
  finger: P({ waves: [{ wave: 'tri', level: 0.8, oct: 0 }, { wave: 'saw', level: 0.35, oct: 0 }], cutoff: 1100, env: 600, fd: 0.1, a: 0.004, d: 0.5, s: 0.35, r: 0.1, gain: 0.612 }),
  // keys built on the subtractive voice
  clav: P({ waves: [{ wave: 'square', level: 0.8, oct: 0 }, { wave: 'saw', level: 0.4, oct: 1 }], cutoff: 1800, env: 2400, fd: 0.08, res: 0.45, a: 0.001, d: 0.6, s: 0, r: 0.05, gain: 0.24 }),
  epiano: P({ waves: [{ wave: 'sine', level: 1, oct: 0 }], cutoff: 9000, a: 0.002, d: 2.4, s: 0.0, r: 0.35, gain: 0.45, fm: { ratio: 1, index: 1.6, decay: 0.6, ratio2: 14, index2: 0.7, decay2: 0.018 } })
}

// Overrides from the song ("wave", "voices", "attack" ...).
function patchFor(inst: SongInstrument): SynthPatch {
  const base = SYNTHS[inst.preset] ?? SYNTHS['lead-saw']
  const p: SynthPatch = { ...base, waves: inst.wave ? [{ wave: inst.wave === 'supersaw' ? 'saw' : inst.wave, level: 1, oct: 0 }] : base.waves }
  if (inst.wave === 'supersaw') {
    p.voices = 7
    p.detune = Math.max(p.detune, 0.3)
  }
  if (inst.voices !== undefined) p.voices = inst.voices
  if (inst.detune !== undefined) p.detune = inst.detune
  if (inst.attack !== undefined) p.a = inst.attack
  if (inst.decay !== undefined) p.d = inst.decay
  if (inst.sustain !== undefined) p.s = inst.sustain
  if (inst.release !== undefined) p.r = inst.release
  if (inst.cutoff !== undefined) p.cutoff = inst.cutoff
  if (inst.res !== undefined) p.res = inst.res
  if (inst.env !== undefined) p.env = inst.env
  return p
}

class SynthVoice implements Voice {
  m: number
  done = false
  private sr: number
  private p: SynthPatch
  private amp: Env
  private fenv: Decay
  private ph: Float64Array
  private fmPh = 0
  private fmPh2 = 0
  private fmEnv: Decay | null
  private fmEnv2: Decay | null
  private svf = new Svf()
  private age = 0
  private gate: number
  private v: number
  private freq: number
  private target: number
  private glideK: number
  private spread: Float64Array
  private pans: Float64Array
  private filterTick = 0
  constructor(m: number, v: number, gate: number, p: SynthPatch, ctx: VoiceCtx, glideBeats: number, seed: number) {
    this.m = m
    this.v = v
    this.gate = gate
    this.p = p
    this.sr = ctx.sr
    this.amp = new Env(ctx.sr, p.a, p.d, p.s, p.r)
    this.fenv = new Decay(ctx.sr, p.fd)
    this.freq = this.target = mtof(m)
    this.glideK = glideBeats > 0 ? onePole((glideBeats * ctx.spb) / ctx.sr / 3, ctx.sr) : 0
    const n = Math.max(1, p.voices) * p.waves.length
    this.ph = new Float64Array(n)
    // unison voices start at seeded phases (so chords don't phase-cancel), spread in pitch and pan
    const rng = makeRng(seed)
    for (let i = 0; i < n; i++) this.ph[i] = rng.next()
    const u = Math.max(1, p.voices)
    this.spread = new Float64Array(u)
    this.pans = new Float64Array(u)
    for (let i = 0; i < u; i++) {
      const x = u === 1 ? 0 : i / (u - 1) - 0.5
      this.spread[i] = semis(x * p.detune)
      this.pans[i] = x * 1.2
    }
    this.fmEnv = p.fm ? new Decay(ctx.sr, p.fm.decay) : null
    this.fmEnv2 = p.fm?.ratio2 ? new Decay(ctx.sr, p.fm.decay2 ?? 0.02) : null
  }
  release(): void {
    this.amp.off()
  }
  legato(m: number, v: number, gate: number): void {
    this.m = m
    this.target = mtof(m)
    if (!this.glideK) this.freq = this.target
    this.v = Math.max(this.v * 0.6, v)
    this.gate = this.age + gate
    if (this.amp.releasing) {
      this.amp = new Env(this.sr, this.p.a, this.p.d, this.p.s, this.p.r)
      this.fenv = new Decay(this.sr, this.p.fd)
    }
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const p = this.p
    const sr = this.sr
    const u = Math.max(1, p.voices)
    const W = p.waves.length
    const norm = 1 / (W > 1 ? 1 + 0.5 * (W - 1) : 1) / (u > 1 ? 1 + (u - 1) * 0.35 : 1)
    for (let i = from; i < to; i++) {
      if (this.age === this.gate) this.amp.off()
      this.age++
      if (this.glideK) this.freq = this.target + (this.freq - this.target) * this.glideK
      let f = this.freq
      if (p.vib > 0 && this.age > p.vibDelay * sr) f *= semis(p.vib * sinT((this.age / sr) * p.vibRate) * Math.min(1, (this.age - p.vibDelay * sr) / (0.3 * sr)))
      const a = this.amp.next()
      const fe = this.fenv.next()
      // the filter moves every 16 samples (its envelope is slow next to that)
      if ((this.filterTick++ & 15) === 0) this.svf.set(p.cutoff + p.env * fe * (0.4 + 0.6 * this.v), 0.6 + p.res * 7, sr)
      let l = 0
      let r = 0
      if (p.fm) {
        const fm = p.fm
        this.fmPh += (f * fm.ratio) / sr
        if (this.fmPh >= 1) this.fmPh -= Math.floor(this.fmPh)
        let mod = sinT(this.fmPh) * fm.index * (this.fmEnv as Decay).next() * (0.5 + 0.5 * this.v)
        if (fm.ratio2 && this.fmEnv2) {
          this.fmPh2 += (f * fm.ratio2) / sr
          if (this.fmPh2 >= 1) this.fmPh2 -= Math.floor(this.fmPh2)
          mod += sinT(this.fmPh2) * (fm.index2 ?? 0) * this.fmEnv2.next() * this.v
        }
        this.ph[0] += f / sr
        if (this.ph[0] >= 1) this.ph[0] -= 1
        const s = sinT(this.ph[0] + mod / 6.283185307179586)
        l = r = s
      } else {
        for (let k = 0; k < u; k++) {
          const fk = f * this.spread[k]
          let s = 0
          for (let w = 0; w < W; w++) {
            const wv = p.waves[w]
            const dt = (fk * exp2Oct(wv.oct)) / sr
            const idx = k * W + w
            let ph = this.ph[idx] + dt
            if (ph >= 1) ph -= 1
            this.ph[idx] = ph
            s += osc(wv.wave, ph, dt) * wv.level
          }
          const pan = this.pans[k]
          l += s * (1 - pan)
          r += s * (1 + pan)
        }
        l *= norm
        r *= norm
      }
      // one filter on the mid, the stereo spread kept from the unison
      const mid = (l + r) * 0.5
      this.svf.run(mid)
      const y = this.svf.lp * a * this.v * p.gain
      const side = (l - r) * 0.5 * a * this.v * p.gain * 0.6
      L[i] += y + side
      R[i] += y - side
      if (this.amp.done) {
        this.done = true
        return
      }
    }
  }
}
const exp2Oct = (o: number): number => (o === 0 ? 1 : o === 1 ? 2 : o === -1 ? 0.5 : exp2(o))

// ---- organ and piano (additive) ----

class AdditiveVoice implements Voice {
  m: number
  done = false
  private sr: number
  private partials: { ratio: number; level: number; decay: Decay | null; ph: number }[]
  private amp: Env
  private age = 0
  private gate: number
  private gain: number
  private f: number
  private organ: boolean
  private noise: Rng | null
  private hammer: Decay | null
  private hsvf = new Svf()
  constructor(m: number, v: number, gate: number, kind: 'organ' | 'piano', ctx: VoiceCtx, seed: number) {
    this.m = m
    this.sr = ctx.sr
    this.gate = gate
    this.f = mtof(m)
    this.organ = kind === 'organ'
    const rng = makeRng(seed)
    if (this.organ) {
      this.partials = [
        [1, 1],
        [2, 0.65],
        [3, 0.45],
        [4, 0.3],
        [6, 0.18],
        [8, 0.14]
      ].map(([ratio, level]) => ({ ratio, level, decay: null, ph: rng.next() }))
      this.amp = new Env(ctx.sr, 0.006, 0.1, 1, 0.07)
      this.gain = 0.075 * (0.6 + 0.4 * v)
      this.noise = null
      this.hammer = null
    } else {
      // stretched partials (a little inharmonicity), higher ones darker and quicker, brighter when hit harder
      const B = 0.00035
      const bright = 0.6 + 0.8 * v
      this.partials = []
      for (let k = 1; k <= 12; k++) {
        const ratio = k * Math.sqrt(1 + B * k * k)
        if (this.f * ratio > ctx.sr * 0.45) break
        const level = (1 / (k * (1.1 - 0.1 * bright))) * exp2(-(k - 1) * (1.3 - bright * 0.5))
        this.partials.push({ ratio, level, decay: new Decay(ctx.sr, (2.8 * exp2(-(m - 48) / 24)) / (1 + 0.45 * (k - 1))), ph: k === 1 ? 0 : rng.next() * 0.1 })
      }
      this.amp = new Env(ctx.sr, 0.001, 8, 1, 0.22)
      this.gain = 0.2 * (0.35 + 0.65 * v)
      this.noise = makeRng(seed ^ 0x9e37)
      this.hammer = new Decay(ctx.sr, 0.004)
      this.hsvf.set(2500 + 2000 * v, 0.7, ctx.sr)
    }
  }
  release(): void {
    this.amp.off()
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const sr = this.sr
    for (let i = from; i < to; i++) {
      if (this.age === this.gate) this.amp.off()
      this.age++
      const a = this.amp.next()
      let s = 0
      let f = this.f
      if (this.organ) f *= 1 + 0.0012 * sinT((this.age / sr) * 6.1) // a slow rotary wobble
      for (const p of this.partials) {
        p.ph += (f * p.ratio) / sr
        if (p.ph >= 1) p.ph -= Math.floor(p.ph)
        s += sinT(p.ph) * p.level * (p.decay ? p.decay.next() : 1)
      }
      if (this.noise && this.hammer) {
        this.hsvf.run(this.noise.bi())
        s += this.hsvf.lp * this.hammer.next() * 0.6
      }
      const y = s * a * this.gain
      const w = this.organ ? 0.15 * sinT((this.age / sr) * 6.1 + 0.25) : 0
      L[i] += y * (1 - w)
      R[i] += y * (1 + w)
      if (this.amp.done) {
        this.done = true
        return
      }
    }
  }
}

// ---- plucked strings (Karplus-Strong) ----

const PLUCKS: Record<string, { bright: number; decay: number; body: number; gain: number }> = {
  guitar: { bright: 0.5, decay: 0.9965, body: 0.3, gain: 0.5 },
  harp: { bright: 0.32, decay: 0.9985, body: 0.1, gain: 0.5 },
  pizzicato: { bright: 0.55, decay: 0.988, body: 0.4, gain: 0.55 },
  koto: { bright: 0.85, decay: 0.996, body: 0.2, gain: 0.42 },
  nylon: { bright: 0.25, decay: 0.997, body: 0.35, gain: 0.55 }
}

class PluckVoice implements Voice {
  m: number
  done = false
  private buf: Float32Array
  private n: number
  private w = 0
  private ap = 0 // allpass state
  private apIn = 0
  private c: number
  private loss: number
  private bright: number
  private age = 0
  private gate: number
  private gain: number
  private sr: number
  private released = false
  private quiet = 0
  constructor(m: number, v: number, gate: number, preset: string, ctx: VoiceCtx, seed: number) {
    const k = PLUCKS[preset] ?? PLUCKS.guitar
    this.m = m
    this.sr = ctx.sr
    this.gate = gate
    const period = ctx.sr / mtof(m)
    const n0 = Math.max(2, Math.floor(period - 0.6))
    const frac = period - 0.5 - n0
    this.n = n0
    this.c = (1 - frac) / (1 + frac)
    this.buf = new Float32Array(n0)
    // longer strings ring longer: the loss is set per second, not per pass
    this.loss = exp2((log2(k.decay) * 44100 * n0) / ctx.sr / 100)
    this.bright = k.bright * (0.7 + 0.3 * v)
    this.gain = k.gain * (0.3 + 0.7 * v)
    // the pick: seeded noise, darker for a soft touch, a little body
    const rng = makeRng(seed)
    let lp = 0
    const a = 0.2 + 0.75 * this.bright
    for (let i = 0; i < n0; i++) {
      lp += a * (rng.bi() - lp)
      this.buf[i] = lp * (1 - k.body) + k.body * sinT(i / n0)
    }
  }
  release(): void {
    this.released = true
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const n = this.n
    const loss = this.released ? this.loss * 0.985 : this.loss
    for (let i = from; i < to; i++) {
      if (this.age === this.gate) this.released = true
      this.age++
      const cur = this.buf[this.w]
      const nxt = this.buf[this.w + 1 < n ? this.w + 1 : 0]
      const avg = (cur + nxt) * 0.5
      const lpOut = (avg * (1 - this.bright * 0.5) + cur * this.bright * 0.5) * loss
      // fractional tuning: a first-order allpass
      const y = this.c * (lpOut - this.ap) + this.apIn
      this.apIn = lpOut
      this.ap = y
      this.buf[this.w] = y
      if (++this.w === n) this.w = 0
      const out = cur * this.gain
      L[i] += out
      R[i] += out
      if (Math.abs(cur) < 1e-4) {
        if (++this.quiet > n * 2) {
          this.done = true
          return
        }
      } else this.quiet = 0
    }
  }
}

// ---- the sampler ----

class SamplerVoice implements Voice {
  m: number
  done = false
  private src: Float32Array
  private pos = 0
  private rate: number
  private amp: Env
  private age = 0
  private gate: number
  private gain: number
  private oneShot: boolean
  constructor(m: number, v: number, gate: number, src: Float32Array, root: number, ctx: VoiceCtx, attack: number, release: number, oneShot: boolean) {
    this.m = m
    this.src = src
    this.rate = semis(m - root)
    this.gate = gate
    this.amp = new Env(ctx.sr, attack, 1, 1, release)
    this.gain = (0.3 + 0.7 * v * v) * 0.7
    this.oneShot = oneShot
  }
  release(): void {
    if (!this.oneShot) this.amp.off()
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const s = this.src
    const n = s.length
    for (let i = from; i < to; i++) {
      if (this.age === this.gate && !this.oneShot) this.amp.off()
      this.age++
      const i0 = Math.floor(this.pos)
      if (i0 >= n - 1) {
        this.done = true
        return
      }
      // cubic (Hermite) read between samples
      const f = this.pos - i0
      const xm = s[i0 > 0 ? i0 - 1 : 0]
      const x0 = s[i0]
      const x1 = s[i0 + 1]
      const x2 = s[i0 + 2 < n ? i0 + 2 : n - 1]
      const c1 = 0.5 * (x1 - xm)
      const c2 = xm - 2.5 * x0 + 2 * x1 - 0.5 * x2
      const c3 = 0.5 * (x2 - xm) + 1.5 * (x0 - x1)
      const y = ((c3 * f + c2) * f + c1) * f + x0
      this.pos += this.rate
      const a = this.amp.next()
      L[i] += y * a * this.gain
      R[i] += y * a * this.gain
      if (this.amp.done) {
        this.done = true
        return
      }
    }
  }
}

// ---- the loop player: tempo-synced, pitch on its own ----

class LoopVoice implements Voice {
  m: number
  done = false
  private src: Float32Array
  private tempo: number // source samples per output sample
  private pitch: number
  private G: number
  private H: number
  private age = 0
  private gate: number
  private fade = -1
  private fadeLen: number
  private gain: number
  private tmp: Float32Array
  constructor(m: number, v: number, gate: number, src: Float32Array, loopBpm: number, pitchSemis: number, ctx: VoiceCtx) {
    this.m = m
    this.src = src
    this.tempo = ctx.bpm / loopBpm
    this.pitch = semis(pitchSemis + (m - 60))
    this.G = Math.round(0.046 * ctx.sr)
    this.H = Math.round(this.G / 4)
    this.gate = gate
    this.fadeLen = Math.round(0.01 * ctx.sr)
    this.gain = (0.4 + 0.6 * v) * 0.8
    this.tmp = new Float32Array(256)
  }
  release(): void {
    if (this.fade < 0) this.fade = this.fadeLen
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const n = to - from
    if (this.tmp.length < n) this.tmp = new Float32Array(n)
    const tmp = this.tmp
    tmp.fill(0, 0, n)
    const a0 = this.age
    const a1 = a0 + n
    const { G, H } = this
    // same-tempo-and-pitch loops play straight through; otherwise grains overlap-add
    if (this.tempo === 1 && this.pitch === 1) {
      for (let j = 0; j < n; j++) tmp[j] = this.src[(a0 + j) % this.src.length] * this.gain
    } else {
      const kFirst = Math.floor((a0 - G) / H) + 1
      const kLast = Math.floor((a1 - 1) / H)
      for (let k = Math.max(kFirst, -3); k <= kLast; k++) {
        const o = k * H
        const src0 = (o + G / 2) * this.tempo - (G / 2) * this.pitch
        stretchGrain(this.src, src0, this.pitch, G, o, tmp, a0, 0, n, this.gain)
      }
    }
    for (let j = 0; j < n; j++) {
      const age = a0 + j
      if (age === this.gate && this.fade < 0) this.fade = this.fadeLen
      let g = 1
      if (this.fade >= 0) {
        g = this.fade / this.fadeLen
        if (this.fade > 0) this.fade--
      }
      const y = tmp[j] * g
      L[from + j] += y
      R[from + j] += y
    }
    this.age = a1
    if (this.fade === 0) this.done = true
  }
}

// ---- the drum machine ----

interface DrumKit {
  kick: { f0: number; f1: number; pd: number; ad: number; click: number; drive: number }
  snare: { t1: number; t2: number; td: number; nd: number; tone: number; bp: number }
  hat: { cd: number; od: number; bp: number; metal: number }
  lp: number // a kit-wide low-pass (lofi), 0 = none
  gain: number
}
const KITS: Record<string, DrumKit> = {
  '808': { kick: { f0: 48, f1: 165, pd: 0.03, ad: 0.5, click: 0.12, drive: 0 }, snare: { t1: 175, t2: 330, td: 0.09, nd: 0.15, tone: 0.55, bp: 2600 }, hat: { cd: 0.04, od: 0.38, bp: 9000, metal: 1 }, lp: 0, gain: 0.7 },
  '909': { kick: { f0: 52, f1: 230, pd: 0.018, ad: 0.27, click: 0.45, drive: 0.35 }, snare: { t1: 190, t2: 340, td: 0.07, nd: 0.2, tone: 0.4, bp: 3600 }, hat: { cd: 0.05, od: 0.42, bp: 10500, metal: 0.55 }, lp: 0, gain: 0.7 },
  house: { kick: { f0: 50, f1: 190, pd: 0.024, ad: 0.32, click: 0.3, drive: 0.15 }, snare: { t1: 185, t2: 320, td: 0.08, nd: 0.17, tone: 0.45, bp: 3000 }, hat: { cd: 0.045, od: 0.33, bp: 10000, metal: 0.7 }, lp: 0, gain: 0.7 },
  lofi: { kick: { f0: 55, f1: 150, pd: 0.03, ad: 0.24, click: 0.08, drive: 0.1 }, snare: { t1: 200, t2: 310, td: 0.06, nd: 0.13, tone: 0.5, bp: 2200 }, hat: { cd: 0.035, od: 0.25, bp: 8000, metal: 0.6 }, lp: 3800, gain: 0.77 },
  trap: { kick: { f0: 43, f1: 120, pd: 0.05, ad: 1.1, click: 0.2, drive: 0.25 }, snare: { t1: 200, t2: 360, td: 0.06, nd: 0.14, tone: 0.3, bp: 4200 }, hat: { cd: 0.03, od: 0.3, bp: 11000, metal: 0.8 }, lp: 0, gain: 0.7 }
}
const METAL = [205.3, 304.4, 369.6, 522.7, 540, 800].map((f) => f * 1.7)

class DrumVoice implements Voice {
  m: number
  done = false
  private sr: number
  private kit: DrumKit
  private age = 0
  private len: number
  private v: number
  private rng: Rng
  private ph = 0
  private mph: Float64Array
  private s1 = new Svf()
  private s2 = new Svf()
  private lp = new Svf()
  private amp: Decay
  private tone: Decay
  private pitch: Decay
  private noise: Decay
  private choked = false
  private chokeK = 1
  private chokeG = 1
  constructor(m: number, v: number, kit: string, ctx: VoiceCtx, seed: number) {
    this.m = m
    this.v = v
    this.sr = ctx.sr
    this.kit = KITS[kit] ?? KITS['909']
    this.rng = makeRng(seed)
    this.mph = new Float64Array(6)
    for (let i = 0; i < 6; i++) this.mph[i] = this.rng.next()
    const K = this.kit
    const sr = ctx.sr
    let ad = 0.2
    let td = 0.1
    let nd = 0.1
    let pd = 0.03
    switch (m) {
      case 36:
        ad = K.kick.ad
        pd = K.kick.pd
        nd = 0.004
        break
      case 38:
        td = K.snare.td
        nd = K.snare.nd
        ad = Math.max(td, nd)
        this.s1.set(K.snare.bp, 0.7, sr)
        break
      case 39:
        nd = 0.16
        ad = 0.2
        this.s1.set(1150, 1.4, sr)
        break
      case 42:
      case 46:
        nd = m === 42 ? K.hat.cd : K.hat.od
        ad = nd
        this.s1.set(K.hat.bp, 0.9, sr)
        this.s2.set(6800, 0.7, sr)
        break
      case 37:
        td = 0.022
        nd = 0.008
        ad = 0.03
        this.s1.set(1700, 2, sr)
        break
      case 45:
      case 47:
      case 50:
        td = 0.32
        pd = 0.07
        nd = 0.03
        ad = 0.35
        break
      case 56:
        td = 0.22
        ad = 0.25
        this.s1.set(900, 1.6, sr)
        break
      case 49:
      case 51:
        nd = m === 49 ? 1.3 : 0.8
        ad = nd
        this.s1.set(m === 49 ? 5000 : 7500, 0.6, sr)
        this.s2.set(3500, 0.7, sr)
        break
      default:
        nd = 0.06
        ad = 0.08
        this.s1.set(7000, 0.8, sr)
    }
    this.amp = new Decay(sr, ad)
    this.tone = new Decay(sr, td)
    this.noise = new Decay(sr, nd)
    this.pitch = new Decay(sr, pd)
    this.len = Math.round(Math.max(ad, td, nd) * 7 * sr) + 64
    if (K.lp) this.lp.set(K.lp, 0.7, sr)
  }
  release(): void {
    // drums ring out by themselves
  }
  choke(): void {
    this.choked = true
    this.chokeK = onePole(0.008, this.sr)
  }
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const sr = this.sr
    const K = this.kit
    const m = this.m
    for (let i = from; i < to; i++) {
      if (this.age++ >= this.len) {
        this.done = true
        return
      }
      if (this.choked) {
        this.chokeG *= this.chokeK
        if (this.chokeG < 1e-4) {
          this.done = true
          return
        }
      }
      let y = 0
      if (m === 36) {
        const p = this.pitch.next()
        const f = K.kick.f0 + (K.kick.f1 - K.kick.f0) * p
        this.ph += f / sr
        if (this.ph >= 1) this.ph -= 1
        const body = sinT(this.ph) * this.amp.next()
        const click = this.rng.bi() * this.noise.next() * K.kick.click
        y = body + click
        if (K.kick.drive) y = softClip(y * (1 + K.kick.drive * 3)) / (1 + K.kick.drive)
        y *= 0.95
      } else if (m === 38) {
        this.ph += K.snare.t1 / sr
        if (this.ph >= 1) this.ph -= 1
        this.mph[0] += K.snare.t2 / sr
        if (this.mph[0] >= 1) this.mph[0] -= 1
        const t = (sinT(this.ph) + 0.6 * sinT(this.mph[0])) * this.tone.next() * K.snare.tone
        this.s1.run(this.rng.bi())
        y = (t + (this.s1.bp * 1.6 + this.s1.hp * 0.3) * this.noise.next()) * 0.7
        this.amp.next()
      } else if (m === 39) {
        // three quick bursts, then the tail
        const ms = (this.age / sr) * 1000
        const burst = ms < 30 ? (ms % 10 < 2 ? 1 : 0.35 * (1 - (ms % 10) / 10)) : 1
        this.s1.run(this.rng.bi())
        y = this.s1.bp * 2.2 * (ms < 30 ? burst : this.noise.next())
        if (ms >= 30) this.amp.next()
      } else if (m === 42 || m === 46 || m === 49 || m === 51) {
        let metal = 0
        for (let k = 0; k < 6; k++) {
          this.mph[k] += METAL[k] / sr
          if (this.mph[k] >= 1) this.mph[k] -= 1
          metal += this.mph[k] < 0.5 ? 1 : -1
        }
        const mix = m >= 49 ? 0.5 : K.hat.metal
        const x = (metal / 6) * mix + this.rng.bi() * (1 - mix * 0.6)
        this.s1.run(x)
        this.s2.run(this.s1.bp)
        y = this.s2.hp * this.noise.next() * (m >= 49 ? 0.9 : 1.1)
        this.amp.next()
      } else if (m === 37) {
        this.ph += 1700 / sr
        if (this.ph >= 1) this.ph -= 1
        this.s1.run(this.rng.bi())
        y = (1 - 4 * Math.abs(this.ph - 0.5)) * this.tone.next() * 0.6 + this.s1.bp * this.noise.next()
        this.amp.next()
      } else if (m === 45 || m === 47 || m === 50) {
        const base = m === 45 ? 95 : m === 47 ? 135 : 190
        const f = base * (1 + 0.45 * this.pitch.next())
        this.ph += f / sr
        if (this.ph >= 1) this.ph -= 1
        y = sinT(this.ph) * this.tone.next() * 0.9 + this.rng.bi() * this.noise.next() * 0.2
        this.amp.next()
      } else if (m === 56) {
        this.ph += 540 / sr
        if (this.ph >= 1) this.ph -= 1
        this.mph[0] += 800 / sr
        if (this.mph[0] >= 1) this.mph[0] -= 1
        this.s1.run((this.ph < 0.5 ? 1 : -1) + (this.mph[0] < 0.5 ? 1 : -1))
        y = this.s1.bp * this.tone.next() * 0.7
        this.amp.next()
      } else {
        // shaker: a soft attack on high noise
        const atk = Math.min(1, this.age / (0.008 * sr))
        this.s1.run(this.rng.bi())
        y = this.s1.hp * this.noise.next() * atk * 0.8
        this.amp.next()
      }
      if (K.lp) {
        this.lp.run(y)
        y = this.lp.lp
      }
      y *= this.v * K.gain * this.chokeG
      const pan = m === 42 || m === 46 ? 0.15 : m === 45 ? -0.25 : m === 50 ? 0.25 : 0
      L[i] += y * (1 - pan)
      R[i] += y * (1 + pan)
    }
  }
}

// ---- the factory ----

export const MONO = new Set(['bass'])

export function voiceFor(inst: SongInstrument, m: number, v: number, gate: number, ctx: VoiceCtx, seed: number): Voice | null {
  switch (inst.type) {
    case 'drums':
      if (inst.zones) return samplerVoice(inst, m, v, gate, ctx, true)
      return new DrumVoice(m, v, inst.preset, ctx, seed)
    case 'bass':
      return new SynthVoice(m, v, gate, patchFor(inst), ctx, inst.glide ?? (inst.preset === 'acid' ? 0.12 : 0.05), seed)
    case 'synth':
      return new SynthVoice(m, v, gate, patchFor(inst), ctx, 0, seed)
    case 'keys':
      if (inst.preset === 'organ' || inst.preset === 'piano') return new AdditiveVoice(m, v, gate, inst.preset, ctx, seed)
      return new SynthVoice(m, v, gate, patchFor(inst), ctx, 0, seed)
    case 'pluck':
      return new PluckVoice(m, v, gate, inst.preset, ctx, seed)
    case 'sampler':
      return samplerVoice(inst, m, v, gate, ctx, !!inst.zones && inst.zones.every((z) => z.lo === z.hi))
    case 'loop': {
      const src = inst.loop ? ctx.samples.get(inst.loop.key) : undefined
      if (!src || !inst.loop) return null
      return new LoopVoice(m, v, gate, src, inst.loop.bpm, inst.pitch ?? 0, ctx)
    }
  }
  return null
}

function samplerVoice(inst: SongInstrument, m: number, v: number, gate: number, ctx: VoiceCtx, drums: boolean): Voice | null {
  const z = inst.zones?.find((x) => m >= x.lo && m <= x.hi)
  if (!z) return null
  const src = ctx.samples.get(z.key)
  if (!src) return null
  return new SamplerVoice(m, v, gate, src, drums ? m : z.root, ctx, inst.attack ?? 0.001, inst.release ?? (drums ? 0.05 : 0.35), drums)
}

// Drum voices: a closed hat chokes a ringing open one.
export function chokeOpenHats(voices: Voice[]): void {
  for (const v of voices) if (v.m === 46 && v instanceof DrumVoice) v.choke()
}
